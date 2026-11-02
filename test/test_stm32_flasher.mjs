#!/usr/bin/env node
// Exercises stm32_flasher.js against a simulated ST-Link V2 and STM32L051.
// No hardware needed. Usage: node --test test/test_stm32_flasher.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseIntelHex, buildImage, imagePages, flashFirmware, FLASH_BASE, PAGE_SIZE,
} from '../stm32_flasher.js';

const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const le32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];

const PECR = 0x40022004;
const PEKEYR = 0x4002200c;
const PRGKEYR = 0x40022010;
const SR = 0x40022018;
const OBR = 0x4002201c;
const DHCSR = 0xe000edf0;
const DEMCR = 0xe000edfc;
const AIRCR = 0xe000ed0c;

// A fake USBDevice: an ST-Link V2 wired to an STM32L0 flash controller model.
class SimulatedProbe {
  constructor(opts = {}) {
    this.devId = opts.devId ?? 0x417;
    this.flashSize = opts.flashSize ?? 64 * 1024;
    this.rdp = opts.rdp ?? 0xaa;
    this.mode = opts.mode ?? 1;
    this.idcode = opts.idcode ?? 0x0bc11477;
    this.jtag = opts.jtag ?? 37;
    this.protectedPage = opts.protectedPage ?? null;
    this.corruptAt = opts.corruptAt ?? null;
    this.waitsPerWrite = opts.waitsPerWrite ?? 0;
    this.hang = opts.hang ?? false;
    this.claimError = opts.claimError ?? null;

    this.flash = new Uint8Array(this.flashSize).fill(0xaa);
    this.erased = [];
    this.pecr = 3; // PELOCK | PRGLOCK
    this.sr = 0;
    this.busyPolls = 0;
    this.peKeys = [];
    this.prgKeys = [];
    this.halted = false;
    this.haltOnReset = false;
    this.resets = 0;
    this.running = true;
    this.watchdogFrozen = false;
    this.reply = null;
    this.commands = [];
    this.opened = false;
    this.claimed = false;
    this.configuration = null;
    this.apOpen = false;
  }

  async open() { this.opened = true; }
  async selectConfiguration() { this.configuration = {}; }
  async claimInterface() {
    if (this.claimError) throw new Error(this.claimError);
    this.claimed = true;
  }
  async releaseInterface() { this.claimed = false; }
  async close() { this.opened = false; }

  async transferOut(endpoint, frame) {
    assert.equal(endpoint, 2);
    assert.equal(frame.length, 16);
    this.commands.push(frame[0] === 0xf2 ? frame[1] : frame[0]);
    this.reply = this.execute(frame);
    return { status: 'ok' };
  }

  async transferIn(endpoint, length) {
    assert.equal(endpoint, 1);
    if (this.hang) return new Promise(() => {});
    assert.ok(this.reply, 'read with no reply pending');
    assert.equal(this.reply.length, length, 'reply length');
    const data = Uint8Array.from(this.reply);
    this.reply = null;
    return { status: 'ok', data: new DataView(data.buffer) };
  }

  execute(f) {
    switch (f[0]) {
      case 0xf1: {
        const packed = (2 << 12) | (this.jtag << 6);
        return [packed >> 8, packed & 0xff, 0x83, 0x04, 0x48, 0x37];
      }
      case 0xf5: return [this.mode, 0];
      case 0xf3: this.mode = 1; return null;
      case 0xf4: this.mode = 1; return null;
      case 0xf2: return this.debug(f);
      default: throw new Error(`unknown command ${f[0]}`);
    }
  }

  debug(f) {
    // The flasher must open the AP first on J28+, as OpenOCD does.
    if ([0x36, 0x35].includes(f[1]) && this.jtag >= 28 && !this.apOpen) {
      return f[1] === 0x36 ? [0x1d, 0, 0, 0, 0, 0, 0, 0] : [0x1d, 0];
    }
    switch (f[1]) {
      case 0x21: this.mode = 1; return null;
      case 0x30:
        assert.equal(f[2], 0xa3, 'must enter SWD');
        this.mode = 2;
        return [0x80, 0];
      case 0x43: return [0x80, 0];
      case 0x4b:
        assert.ok(this.jtag >= 28, 'older firmware has no INIT_AP');
        this.apOpen = true;
        return [0x80, 0];
      case 0x31: return [0x80, 0, 0, 0, ...le32(this.idcode), 0, 0, 0, 0];
      case 0x36: return [0x80, 0, 0, 0, ...le32(this.read(u32(f, 2)))];
      case 0x35:
        if (this.pendingWaits > 0) { this.pendingWaits--; return [0x10, 0]; }
        this.write(u32(f, 2), u32(f, 6));
        this.pendingWaits = this.waitsPerWrite;
        return [0x80, 0];
      case 0x07: {
        const address = u32(f, 2);
        const length = f[6] | (f[7] << 8);
        assert.equal(length % 4, 0, 'block read must be whole words');
        assert.ok(length <= 1024, 'block read too long');
        assert.ok(Math.floor(address / 1024) === Math.floor((address + length - 1) / 1024), 'read crosses 1 KB');
        const o = address - FLASH_BASE;
        const out = [...this.flash.subarray(o, o + length)];
        if (this.corruptAt !== null && this.corruptAt >= o && this.corruptAt < o + length) out[this.corruptAt - o] ^= 1;
        return out;
      }
      case 0x3b: return [0x80, 0];
      default: throw new Error(`unknown debug command ${f[1]}`);
    }
  }

  read(address) {
    switch (address) {
      case DHCSR: return this.halted ? 1 << 17 : 0;
      case 0x40015800: return this.devId | (0x1000 << 16);
      case 0x1ff8007c: return this.flashSize / 1024;
      case 0x40021034: return 0;
      case PECR: return this.pecr;
      case OBR: return this.rdp;
      case SR:
        if (this.busyPolls > 0) { this.busyPolls--; return 1; }
        return this.sr;
      default: throw new Error(`read from unmodelled ${address.toString(16)}`);
    }
  }

  write(address, value) {
    if (address >= FLASH_BASE && address < FLASH_BASE + this.flashSize) return this.writeFlash(address - FLASH_BASE, value);
    switch (address) {
      case DHCSR:
        assert.equal(value >>> 16, 0xa05f, 'DHCSR key');
        this.halted = (value & 3) === 3;
        return;
      case DEMCR: this.haltOnReset = (value & 1) === 1; return;
      case AIRCR:
        assert.equal(value, 0x05fa0004);
        this.resets++;
        this.pecr = 3;
        this.peKeys = [];
        this.prgKeys = [];
        this.halted = this.haltOnReset;
        this.running = !this.haltOnReset;
        return;
      case 0x40021034: assert.ok(value & (1 << 22)); return;
      case 0x40015808: this.watchdogFrozen = (value & 0x1800) === 0x1800; return;
      case PEKEYR:
        this.peKeys.push(value);
        if (this.peKeys.join() === [0x89abcdef, 0x02030405].join()) this.pecr &= ~1;
        return;
      case PRGKEYR:
        assert.equal(this.pecr & 1, 0, 'PRGKEYR needs PELOCK cleared first');
        this.prgKeys.push(value);
        if (this.prgKeys.join() === [0x8c9daebf, 0x13141516].join()) this.pecr &= ~2;
        return;
      case PECR: this.pecr = value; return;
      case SR: this.sr &= ~value; return;
      default: throw new Error(`write to unmodelled ${address.toString(16)}`);
    }
  }

  writeFlash(offset, value) {
    assert.ok(this.halted, 'core must be halted during programming');
    assert.ok(this.watchdogFrozen, 'watchdogs must be frozen during programming');
    assert.equal(this.pecr & 3, 0, 'flash must be unlocked');
    assert.equal(this.busyPolls, 0, 'flash written while busy');
    const page = Math.floor(offset / PAGE_SIZE);
    this.busyPolls = 1;
    if (page === this.protectedPage) { this.sr |= 1 << 8; return; }
    if (this.pecr === ((1 << 9) | (1 << 3))) {
      assert.equal(offset % PAGE_SIZE, 0, 'erase must target the page start');
      assert.equal(value, 0);
      this.flash.fill(0, offset, offset + PAGE_SIZE);
      this.erased.push(page);
      return;
    }
    assert.equal(this.pecr, 0, 'word write needs PECR clear');
    assert.equal(offset % 4, 0, 'word write must be aligned');
    if (u32(this.flash, offset) !== 0) { this.sr |= 1 << 16; return; } // NOTZEROERR
    this.flash.set(le32(value), offset);
  }
}

function hexRecord(type, address, data = []) {
  const bytes = [data.length, (address >> 8) & 0xff, address & 0xff, type, ...data];
  const checksum = (-bytes.reduce((a, b) => a + b, 0)) & 0xff;
  return ':' + [...bytes, checksum].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function pattern(length, seed = 1) {
  return Uint8Array.from({ length }, (_, i) => (i * 7 + seed) & 0xff);
}

const image = (length = 16) => [{ address: FLASH_BASE, data: pattern(length) }];

test('parseIntelHex resolves extended addresses and stops at EOF', () => {
  const text = [
    hexRecord(4, 0, [0x08, 0x00]),
    hexRecord(0, 0x0010, [1, 2, 3, 4]),
    hexRecord(2, 0, [0x10, 0x00]),
    hexRecord(0, 0x0000, [5, 6]),
    hexRecord(5, 0, [0x08, 0, 0, 0xc1]),
    hexRecord(1, 0),
    'not hex, but after EOF',
  ].join('\r\n');
  const chunks = parseIntelHex(text);
  assert.equal(chunks[0].address, 0x08000010);
  assert.deepEqual([...chunks[0].data], [1, 2, 3, 4]);
  assert.equal(chunks[1].address, 0x10000); // a segment record replaces the linear base
  assert.equal(chunks.length, 2);
});

test('parseIntelHex rejects bad checksum, garbage and truncation', () => {
  assert.throws(() => parseIntelHex(':0400000001020304FF\n' + hexRecord(1, 0)), /kontrolní součet/);
  assert.throws(() => parseIntelHex('hello\n'), /neplatný formát/);
  assert.throws(() => parseIntelHex(hexRecord(0, 0, [1, 2])), /neúplný/);
});

test('buildImage word-aligns, pads with the L0 erased value and merges neighbours', () => {
  const segments = buildImage([
    { address: FLASH_BASE + 2, data: Uint8Array.of(0x11, 0x22, 0x33) },
    { address: FLASH_BASE + 5, data: Uint8Array.of(0x44) },
    { address: FLASH_BASE + 0x100, data: Uint8Array.of(0x55) },
  ]);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].address, FLASH_BASE);
  assert.deepEqual([...segments[0].data], [0, 0, 0x11, 0x22, 0x33, 0x44, 0, 0]);
  assert.deepEqual([...segments[1].data], [0x55, 0, 0, 0]);
});

test('buildImage rejects data outside flash and empty files', () => {
  assert.throws(() => buildImage([{ address: 0x1ff80000, data: Uint8Array.of(1) }]), /mimo flash/);
  assert.throws(() => buildImage([{ address: FLASH_BASE, data: new Uint8Array(32 * 1024 + 1) }], 32 * 1024), /mimo flash/);
  assert.throws(() => buildImage([]), /žádná data/);
});

test('imagePages lists only the pages the image touches', () => {
  const pages = imagePages([
    { address: FLASH_BASE + PAGE_SIZE - 4, data: new Uint8Array(8) },
    { address: FLASH_BASE + PAGE_SIZE * 10, data: new Uint8Array(4) },
  ]);
  assert.deepEqual(pages, [0, 1, 10]);
});

test('flashes a full-size image, verifies it, runs it and releases the probe', async () => {
  const probe = new SimulatedProbe();
  const firmware = pattern(64 * 1024);
  const phases = new Set();
  const result = await flashFirmware(probe, [{ address: FLASH_BASE, data: firmware }], {
    progress: (phase) => phases.add(phase),
  });
  assert.deepEqual(probe.flash, firmware);
  assert.equal(result.pages, 512);
  assert.deepEqual([...phases], ['erase', 'write', 'verify']);
  assert.equal(probe.running, true, 'app must run after flashing');
  assert.equal(probe.halted, false);
  assert.equal(probe.pecr, 3, 'reset must relock the flash');
  assert.equal(probe.mode, 1, 'probe must leave debug mode');
  assert.equal(probe.claimed, false);
  assert.equal(probe.opened, false);
});

test('leaves pages outside the image untouched', async () => {
  const probe = new SimulatedProbe();
  const firmware = pattern(300);
  await flashFirmware(probe, [{ address: FLASH_BASE + PAGE_SIZE * 4, data: firmware }]);
  assert.deepEqual(probe.erased, [4, 5, 6]);
  assert.equal(probe.flash[0], 0xaa);
  assert.equal(probe.flash[PAGE_SIZE * 7], 0xaa);
  assert.deepEqual(probe.flash.slice(PAGE_SIZE * 4, PAGE_SIZE * 4 + 300), firmware);
});

for (const [name, mode, exit] of [['DFU', 0, 0xf3], ['SWIM', 3, 0xf4], ['debug', 2, 0x21]]) {
  test(`leaves ${name} mode before entering SWD`, async () => {
    const probe = new SimulatedProbe({ mode });
    await flashFirmware(probe, image());
    assert.ok(probe.commands.indexOf(exit) !== -1);
    assert.ok(probe.commands.indexOf(exit) < probe.commands.indexOf(0x30));
  });
}

test('skips the SWD clock command on firmware that lacks it', async () => {
  const probe = new SimulatedProbe({ jtag: 17 });
  await flashFirmware(probe, image());
  assert.ok(!probe.commands.includes(0x43));
});

test('rejects probe firmware without the V2 debug API', async () => {
  await assert.rejects(flashFirmware(new SimulatedProbe({ jtag: 9 }), image()), /příliš starý/);
});

test('retries register writes while the target reports WAIT', async () => {
  const probe = new SimulatedProbe({ waitsPerWrite: 2 });
  await flashFirmware(probe, image());
  assert.deepEqual(probe.flash.slice(0, 16), pattern(16));
});

test('refuses an image larger than the chip reports, before erasing', async () => {
  const probe = new SimulatedProbe({ flashSize: 32 * 1024 });
  await assert.rejects(flashFirmware(probe, [{ address: FLASH_BASE, data: new Uint8Array(33 * 1024) }]), /mimo flash/);
  assert.deepEqual(probe.erased, []);
  assert.equal(probe.running, true, 'existing firmware must keep running');
});

test('refuses a different MCU, before erasing', async () => {
  const probe = new SimulatedProbe({ devId: 0x440 });
  await assert.rejects(flashFirmware(probe, image()), /očekávám STM32L05x/);
  assert.deepEqual(probe.erased, []);
  assert.equal(probe.running, true);
});

test('refuses a read-protected chip, before erasing', async () => {
  const probe = new SimulatedProbe({ rdp: 0xbb });
  await assert.rejects(flashFirmware(probe, image()), /RDP/);
  assert.deepEqual(probe.erased, []);
});

test('reports a write-protected page', async () => {
  const probe = new SimulatedProbe({ protectedPage: 0 });
  await assert.rejects(flashFirmware(probe, image()), /WRP/);
  assert.equal(probe.opened, false);
});

test('detects a verify mismatch at the right address', async () => {
  const probe = new SimulatedProbe({ corruptAt: 1000 });
  await assert.rejects(flashFirmware(probe, image(4096)), /0x080003E8/);
});

test('gives a wiring hint when no target answers on SWD', async () => {
  const probe = new SimulatedProbe({ idcode: 0 });
  await assert.rejects(flashFirmware(probe, image()), /SWDIO/);
  assert.equal(probe.opened, false);
});

test('points at OpenOCD and the driver when the interface cannot be claimed', async () => {
  const probe = new SimulatedProbe({ claimError: 'Unable to claim interface.' });
  await assert.rejects(flashFirmware(probe, image()), /OpenOCD.*WinUSB/);
});

test('times out instead of hanging on a stuck probe', async () => {
  const probe = new SimulatedProbe({ hang: true });
  await assert.rejects(flashFirmware(probe, image()), /neodpovídá/);
});
