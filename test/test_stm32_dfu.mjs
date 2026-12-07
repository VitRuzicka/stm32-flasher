#!/usr/bin/env node
// Exercises stm32_dfu.js against a simulated ST ROM DFU bootloader (DfuSe) in an STM32L433.
// No hardware needed. Usage: node --test test/test_stm32_dfu.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseMemoryLayout, describeDevice, checkLockControllerImage, lockControllerSegments, flashLockController,
  BOOTLOADER_ADDRESS, METADATA_ADDRESS, APP_ADDRESS,
} from '../stm32_dfu.js';

const FLASH_BASE = 0x08000000;
const L433_FLASH = '@Internal Flash  /0x08000000/128*0002Kg';
const IDLE = 2, DNLOAD_SYNC = 3, DNBUSY = 4, DNLOAD_IDLE = 5, UPLOAD_IDLE = 9, ERROR = 10;
const errTARGET = 1, errPROG = 6, errSTALLEDPKT = 15;

const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const le32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];

// A fake USBDevice: ST's ROM DFU bootloader in front of an STM32L4 flash model, per AN3156.
class SimulatedDfu {
  constructor(opts = {}) {
    this.vendorId = 0x0483;
    this.productId = 0xdf11;
    this.serialNumber = opts.serial ?? '2064356B5652';
    this.productName = 'STM32  BOOTLOADER';
    this.deviceVersionMajor = 2;
    this.deviceVersionMinor = 0;
    this.flashSize = opts.flashSize ?? 256 * 1024;
    this.layoutName = opts.layoutName ?? L433_FLASH;
    this.transferSize = opts.transferSize ?? 2048;
    this.functionalDescriptor = opts.functionalDescriptor ?? true;
    this.busyPolls = opts.busyPolls ?? 0; // extra dfuDNBUSY answers before an operation is done
    this.failWriteAt = opts.failWriteAt ?? null;
    this.corruptAt = opts.corruptAt ?? null;
    this.claimError = opts.claimError ?? null;
    this.hang = opts.hang ?? false;

    this.flash = new Uint8Array(this.flashSize).fill(opts.fill ?? 0x5a); // old firmware
    this.state = opts.state ?? IDLE;
    this.status = this.state === ERROR ? errTARGET : 0;
    this.pointer = FLASH_BASE;
    this.pending = null;
    this.polls = 0;
    this.massErases = 0;
    this.writes = []; // {address, length}
    this.jumpedTo = null;
    this.opened = false;
    this.claimed = false;
    this.alternate = null;
    this.configurations = [{
      configurationValue: 1,
      interfaces: [{
        interfaceNumber: 0,
        alternates: [
          { alternateSetting: 0, interfaceClass: 0xfe, interfaceSubclass: 1, interfaceProtocol: 2, interfaceName: this.layoutName },
          { alternateSetting: 1, interfaceClass: 0xfe, interfaceSubclass: 1, interfaceProtocol: 2, interfaceName: '@Option Bytes   /0x1FFF7800/01*040 e' },
        ],
      }],
    }];
    this.configuration = null;
  }

  async open() { this.opened = true; }
  async selectConfiguration() { this.configuration = this.configurations[0]; }
  async claimInterface(number) {
    assert.equal(number, 0);
    if (this.claimError) throw new Error(this.claimError);
    this.claimed = true;
  }
  async selectAlternateInterface(number, alternate) {
    assert.ok(this.claimed);
    this.alternate = alternate;
  }
  async releaseInterface() { this.claimed = false; }
  async close() { this.opened = false; }

  checkClassRequest(setup) {
    assert.equal(setup.requestType, 'class');
    assert.equal(setup.recipient, 'interface');
    assert.equal(setup.index, 0);
    assert.ok(this.claimed, 'interface must be claimed');
    assert.equal(this.alternate, 0, 'must use the internal flash alternate setting');
  }

  stall(status = errSTALLEDPKT) {
    this.state = ERROR;
    this.status = status;
    return { status: 'stall', bytesWritten: 0 };
  }

  async controlTransferOut(setup, data) {
    assert.ok(this.jumpedTo === null, 'device has left DFU');
    this.checkClassRequest(setup);
    const bytes = data ? new Uint8Array(data) : new Uint8Array(0);
    switch (setup.request) {
      case 1: { // DNLOAD
        if (this.state !== IDLE && this.state !== DNLOAD_IDLE) return this.stall();
        if (setup.value === 0) {
          if (bytes.length === 0) return this.stall();
          this.pending = { command: [...bytes] };
        } else if (setup.value === 1) {
          return this.stall();
        } else {
          assert.ok(bytes.length <= this.transferSize, 'block longer than wTransferSize');
          this.pending = { address: this.pointer + (setup.value - 2) * this.transferSize, data: bytes };
        }
        this.state = DNLOAD_SYNC;
        this.polls = 0;
        return { status: 'ok', bytesWritten: bytes.length };
      }
      case 4: // CLRSTATUS
        this.state = IDLE;
        this.status = 0;
        return { status: 'ok', bytesWritten: 0 };
      case 6: // ABORT
        if (this.state === ERROR) return this.stall(this.status);
        this.state = IDLE;
        return { status: 'ok', bytesWritten: 0 };
      default: throw new Error(`unexpected request ${setup.request}`);
    }
  }

  async controlTransferIn(setup, length) {
    if (this.hang) return new Promise(() => {});
    assert.ok(this.jumpedTo === null, 'device has left DFU');
    if (setup.requestType === 'standard') return this.getDescriptor(setup, length);
    this.checkClassRequest(setup);
    switch (setup.request) {
      case 3: return this.getStatus(length);
      case 2: return this.upload(setup.value, length);
      default: throw new Error(`unexpected request ${setup.request}`);
    }
  }

  getDescriptor(setup, length) {
    assert.equal(setup.recipient, 'device');
    assert.equal(setup.request, 6);
    assert.equal(setup.value, 0x0200);
    const intf = [9, 4, 0, 0, 0, 0xfe, 1, 2, 4];
    const functional = this.functionalDescriptor
      ? [9, 0x21, 0x0b, 0xff, 0, this.transferSize & 0xff, this.transferSize >> 8, 0x1a, 0x01] : [];
    const body = [...intf, ...functional];
    const total = 9 + body.length;
    const all = Uint8Array.from([9, 2, total & 0xff, total >> 8, 1, 1, 0, 0x80, 50, ...body]);
    return { status: 'ok', data: new DataView(all.slice(0, length).buffer) };
  }

  getStatus(length) {
    assert.equal(length, 6);
    let pollTimeout = 0;
    if (this.state === DNLOAD_SYNC && this.pending.data?.length === 0) {
      // Leave DFU: the ROM answers in dfuMANIFEST, then jumps to the address pointer.
      this.pending = null;
      this.state = 7;
      this.jumpedTo = this.pointer;
    } else if (this.state === DNLOAD_SYNC) {
      this.state = DNBUSY;
      pollTimeout = 1;
    } else if (this.state === DNBUSY) {
      if (this.polls++ < this.busyPolls) {
        pollTimeout = 1;
      } else {
        this.execute();
      }
    }
    const reply = Uint8Array.of(this.status, pollTimeout, 0, 0, this.state, 0);
    return { status: 'ok', data: new DataView(reply.buffer) };
  }

  execute() {
    const pending = this.pending;
    this.pending = null;
    this.state = DNLOAD_IDLE;
    if (pending.command) {
      const [code, ...rest] = pending.command;
      if (code === 0x21 && rest.length === 4) {
        this.pointer = u32(rest, 0);
      } else if (code === 0x41 && rest.length === 0) {
        this.flash.fill(0xff);
        this.massErases++;
      } else {
        this.state = ERROR;
        this.status = errTARGET;
      }
      return;
    }
    const { address, data } = pending;
    const offset = address - FLASH_BASE;
    if (offset < 0 || offset + data.length > this.flashSize || offset % 8 || data.length % 8) {
      this.state = ERROR;
      this.status = errTARGET;
      return;
    }
    if (this.failWriteAt !== null && this.failWriteAt >= address && this.failWriteAt < address + data.length) {
      this.state = ERROR;
      this.status = errPROG;
      return;
    }
    for (let i = 0; i < data.length; i++) {
      assert.equal(this.flash[offset + i], 0xff, `programming a non-erased byte at ${(address + i).toString(16)}`);
    }
    this.flash.set(data, offset);
    this.writes.push({ address, length: data.length });
  }

  upload(block, length) {
    if (this.state !== IDLE && this.state !== UPLOAD_IDLE) {
      this.stall();
      return { status: 'stall', data: new DataView(new ArrayBuffer(0)) };
    }
    assert.ok(block >= 2, 'reading memory needs wBlockNum >= 2');
    assert.ok(length <= this.transferSize);
    const offset = this.pointer + (block - 2) * this.transferSize - FLASH_BASE;
    const out = this.flash.slice(offset, offset + length);
    if (this.corruptAt !== null && this.corruptAt >= offset && this.corruptAt < offset + length) {
      out[this.corruptAt - offset] ^= 1;
    }
    this.state = UPLOAD_IDLE;
    return { status: 'ok', data: new DataView(out.buffer) };
  }
}

// An image as the linker makes it: the initial stack pointer and the reset handler first.
function vectorImage(start, length, seed = 1) {
  const data = Uint8Array.from({ length }, (_, i) => (i * 7 + seed) & 0xff);
  data.set(le32(0x20002000), 0);
  data.set(le32((start + 0x41) | 1), 4);
  return data;
}

const images = (bootloaderLength = 5200, appLength = 48960) => ({
  bootloader: vectorImage(BOOTLOADER_ADDRESS, bootloaderLength, 3),
  app: vectorImage(APP_ADDRESS, appLength, 9),
});

test('parseMemoryLayout reads the STM32L4 and multi-sector STM32F4 descriptions', () => {
  const l4 = parseMemoryLayout(L433_FLASH);
  assert.equal(l4.name, 'Internal Flash');
  assert.deepEqual(l4.regions, [{
    start: 0x08000000, end: 0x08040000, pageSize: 2048, readable: true, erasable: true, writable: true,
  }]);
  const f4 = parseMemoryLayout('@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg');
  assert.equal(f4.regions.length, 3);
  assert.equal(f4.regions[2].end, 0x08100000);
  const ob = parseMemoryLayout('@Option Bytes   /0x1FFF7800/01*040 e');
  assert.equal(ob.regions[0].pageSize, 40);
  assert.equal(ob.regions[0].erasable, false);
  assert.equal(parseMemoryLayout('not a layout'), null);
  assert.equal(parseMemoryLayout('@Flash /0x08000000/lots'), null);
});

test('describeDevice gives the serial number that tells boards apart', () => {
  const info = describeDevice(new SimulatedDfu({ serial: '206F38A0594B' }));
  assert.equal(info.serial, '206F38A0594B');
  assert.equal(info.flashSize, 256 * 1024);
  assert.equal(info.version, '2.0');
});

test('image checks accept real images and catch wrong or swapped files', () => {
  const { bootloader, app } = images();
  checkLockControllerImage('bootloader', bootloader);
  checkLockControllerImage('app', app);
  assert.throws(() => checkLockControllerImage('bootloader', app), /prohozené/);
  assert.throws(() => checkLockControllerImage('app', bootloader), /prohozené/);
  assert.throws(() => checkLockControllerImage('bootloader', new TextEncoder().encode(':020000040800F2\n')), /tabulkou vektorů/);
  assert.throws(() => checkLockControllerImage('bootloader', new Uint8Array(0)), /prázdný/);
  assert.throws(() => checkLockControllerImage('bootloader', vectorImage(BOOTLOADER_ADDRESS, 0x3800 + 8)), /0x08003800/);
  assert.throws(() => checkLockControllerImage('app', vectorImage(APP_ADDRESS, 240 * 1024 + 8)), /nevejde/);
});

test('lockControllerSegments pads to double words with the erased value', () => {
  const segments = lockControllerSegments(images(5203, 101));
  assert.equal(segments[0].data.length, 5208);
  assert.deepEqual([...segments[0].data.subarray(5203)], [0xff, 0xff, 0xff, 0xff, 0xff]);
  assert.equal(segments[1].address, APP_ADDRESS);
  assert.equal(segments[1].data.length, 104);
});

test('mass-erases, writes both images, verifies, leaves DFU and releases the device', async () => {
  const device = new SimulatedDfu();
  const { bootloader, app } = images();
  const phases = new Set();
  const lines = [];
  const result = await flashLockController(device, { bootloader, app }, {
    log: (line) => lines.push(line),
    progress: (phase) => phases.add(phase),
  });
  const at = (address) => address - FLASH_BASE;
  assert.equal(device.massErases, 1);
  assert.deepEqual(device.flash.slice(0, bootloader.length), bootloader);
  assert.ok(device.flash.slice(at(METADATA_ADDRESS), at(APP_ADDRESS)).every((b) => b === 0xff), 'metadata page stays blank');
  assert.deepEqual(device.flash.slice(at(APP_ADDRESS), at(APP_ADDRESS) + app.length), app);
  assert.ok(device.flash.slice(at(APP_ADDRESS) + app.length).every((b) => b === 0xff), 'old firmware is gone');
  assert.deepEqual([...phases], ['erase', 'write', 'verify']);
  assert.equal(device.jumpedTo, BOOTLOADER_ADDRESS, 'leave must start the CAN bootloader');
  assert.equal(result.left, true);
  assert.equal(result.serial, '2064356B5652');
  assert.equal(result.bytes, 5200 + 48960);
  assert.ok(device.writes.every((w) => w.length <= 2048));
  assert.equal(device.claimed, false);
  assert.equal(device.opened, false);
  assert.ok(lines.some((line) => line.includes('2064356B5652')), 'log names the board');
});

test('stays in DFU when asked not to leave', async () => {
  const device = new SimulatedDfu();
  const result = await flashLockController(device, images(), { leave: false });
  assert.equal(device.jumpedTo, null);
  assert.equal(result.left, false);
  assert.equal(device.state, IDLE);
});

test('uses wTransferSize from the DFU functional descriptor', async () => {
  const device = new SimulatedDfu({ transferSize: 1024 });
  await flashLockController(device, images());
  assert.ok(device.writes.every((w) => w.length <= 1024));
  assert.equal(device.writes[0].length, 1024);
});

test('falls back to 2048 B transfers without a functional descriptor', async () => {
  const device = new SimulatedDfu({ functionalDescriptor: false });
  await flashLockController(device, images());
  assert.equal(device.writes[0].length, 2048);
});

test('clears an error state an earlier session left behind', async () => {
  const device = new SimulatedDfu({ state: ERROR });
  await flashLockController(device, images());
  assert.equal(device.massErases, 1);
});

test('aborts an unfinished upload an earlier session left behind', async () => {
  const device = new SimulatedDfu({ state: UPLOAD_IDLE });
  await flashLockController(device, images());
  assert.equal(device.jumpedTo, BOOTLOADER_ADDRESS);
});

test('polls through a long busy period, as during the mass erase', async () => {
  const device = new SimulatedDfu({ busyPolls: 5 });
  await flashLockController(device, images(600, 300));
  assert.equal(device.massErases, 1);
});

test('reports the device error of a failed write and clears it', async () => {
  const device = new SimulatedDfu({ failWriteAt: APP_ADDRESS + 4096 });
  await assert.rejects(flashLockController(device, images()), /0x08005000.*errPROG/);
  assert.equal(device.jumpedTo, null, 'must not leave DFU after a failure');
  assert.equal(device.state, IDLE, 'device must be usable again');
  assert.equal(device.opened, false);
});

test('detects a verify mismatch at the right address', async () => {
  const device = new SimulatedDfu({ corruptAt: 0x4000 + 3000 });
  await assert.rejects(flashLockController(device, images()), /aplikace.*0x08004BB8/);
  assert.equal(device.jumpedTo, null);
});

test('refuses a device with a different flash layout, before erasing', async () => {
  const device = new SimulatedDfu({ layoutName: '@Internal Flash  /0x08000000/512*128 g', flashSize: 64 * 1024 });
  await assert.rejects(flashLockController(device, images()), /STM32L4/);
  assert.equal(device.massErases, 0);
  assert.equal(device.opened, false);
});

test('refuses an application larger than the device flash, before erasing', async () => {
  const device = new SimulatedDfu({ layoutName: '@Internal Flash  /0x08000000/64*0002Kg', flashSize: 128 * 1024 });
  await assert.rejects(flashLockController(device, images(5200, 120 * 1024)), /nevejde/);
  assert.equal(device.massErases, 0);
});

test('refuses swapped images, before erasing', async () => {
  const device = new SimulatedDfu();
  const { bootloader, app } = images();
  await assert.rejects(flashLockController(device, { bootloader: app, app: bootloader }), /prohozené/);
  assert.equal(device.massErases, 0);
});

test('points at the WinUSB driver and Zadig when the device cannot be opened', async () => {
  const device = new SimulatedDfu({ claimError: 'Unable to claim interface.' });
  await assert.rejects(flashLockController(device, images()), /WinUSB.*Zadig/);
});

test('times out instead of hanging on a stuck device', async () => {
  const device = new SimulatedDfu({ hang: true });
  await assert.rejects(flashLockController(device, images()), /neodpovídá/);
  assert.equal(device.opened, false);
});
