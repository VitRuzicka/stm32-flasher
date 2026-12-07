// Lock controller flasher: drives ST's ROM USB DFU bootloader (DfuSe, USB ID 0483:df11) over WebUSB
// and writes the CAN bootloader and the application into an STM32L4.
// It does what these two dfu-util commands do, plus a read-back verify:
//   dfu-util -a 0 -s 0x08000000:mass-erase:force -D bootloader.bin
//   dfu-util -a 0 -s 0x08004000:leave -D LOCK_CTRL-SW.bin
// Contains no DOM code, so test/test_stm32_dfu.mjs can run it against a simulated device.

export const DFU_VID = 0x0483;
export const DFU_PID = 0xdf11;

// Lock controller flash layout: CAN bootloader, a 2 KB metadata page that is left blank, the application.
export const BOOTLOADER_ADDRESS = 0x08000000;
export const METADATA_ADDRESS = 0x08003800;
export const APP_ADDRESS = 0x08004000;
const FLASH_START = 0x08000000;
const EXPECTED_PAGE_SIZE = 2048;
const DEFAULT_FLASH_SIZE = 256 * 1024; // STM32L433xC, used only when the device does not describe its memory
const RAM_RANGES = [[0x10000000, 0x10004000], [0x20000000, 0x20010000]]; // SRAM2 alias, SRAM1 + SRAM2
const WRITE_ALIGN = 8; // the L4 flash is programmed in double words
const ERASED_BYTE = 0xff;

// DFU 1.1 class requests and states, and the DfuSe commands of ST's AN3156.
const DFU_DNLOAD = 1;
const DFU_UPLOAD = 2;
const DFU_GETSTATUS = 3;
const DFU_CLRSTATUS = 4;
const DFU_ABORT = 6;
const STATE_IDLE = 2;
const STATE_DNBUSY = 4;
const STATE_DNLOAD_IDLE = 5;
const STATE_UPLOAD_IDLE = 9;
const STATE_ERROR = 10;
const STATE_NAMES = [
  'appIDLE', 'appDETACH', 'dfuIDLE', 'dfuDNLOAD-SYNC', 'dfuDNBUSY', 'dfuDNLOAD-IDLE', 'dfuMANIFEST-SYNC',
  'dfuMANIFEST', 'dfuMANIFEST-WAIT-RESET', 'dfuUPLOAD-IDLE', 'dfuERROR',
];
const STATUS_NAMES = [
  'OK', 'errTARGET', 'errFILE', 'errWRITE', 'errERASE', 'errCHECK_ERASED', 'errPROG', 'errVERIFY', 'errADDRESS',
  'errNOTDONE', 'errFIRMWARE', 'errVENDOR', 'errUSBR', 'errPOR', 'errUNKNOWN', 'errSTALLEDPKT',
];
const DFUSE_SET_ADDRESS = 0x21;
const DFUSE_ERASE = 0x41;
const DFU_CLASS = 0xfe;
const DFU_SUBCLASS = 0x01;
const DFU_FUNCTIONAL_DESCRIPTOR = 0x21;
const DEFAULT_TRANSFER_SIZE = 2048;

const USB_TIMEOUT_MS = 3000;
const ERASE_TIMEOUT_MS = 60000; // the ROM does not answer while it erases
const WRITE_TIMEOUT_MS = 10000;
const MAX_POLL_WAIT_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const hex32 = (value) => '0x' + (value >>> 0).toString(16).toUpperCase().padStart(8, '0');
const le32 = (value) => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
const readLe32 = (bytes, offset) =>
  (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;

export const DRIVER_HINT = 'Na Windows musí mít „STM32 BOOTLOADER“ ovladač WinUSB (nainstalujte ho programem Zadig), ' +
  'na Linuxu je potřeba udev pravidlo pro 0483:df11. Zavřete také dfu-util a STM32CubeProgrammer.';

//////////////////  device description  //////////////////

// Parses a DfuSe interface name such as "@Internal Flash  /0x08000000/128*0002Kg"
// into {name, regions: [{start, end, pageSize, readable, erasable, writable}]}.
export function parseMemoryLayout(text) {
  if (!text || text[0] !== '@') return null;
  const parts = text.slice(1).split('/');
  const layout = { name: parts[0].trim(), regions: [] };
  for (let i = 1; i + 1 < parts.length; i += 2) {
    let address = Number(parts[i].trim());
    if (!Number.isFinite(address)) return null;
    for (const sector of parts[i + 1].split(',')) {
      const match = /^\s*(\d+)\s*\*\s*(\d+)\s*([ BKM]?)([a-g])\s*$/.exec(sector);
      if (!match) return null;
      const count = Number(match[1]);
      const unit = { K: 1024, M: 1024 * 1024 }[match[3]] || 1;
      const pageSize = Number(match[2]) * unit;
      const type = match[4].charCodeAt(0) - 0x60; // a = 1 … g = 7
      layout.regions.push({
        start: address, end: address + count * pageSize, pageSize,
        readable: !!(type & 1), erasable: !!(type & 2), writable: !!(type & 4),
      });
      address += count * pageSize;
    }
  }
  return layout;
}

function dfuAlternates(configuration) {
  const result = [];
  for (const intf of configuration?.interfaces || []) {
    for (const alt of intf.alternates || []) {
      if (alt.interfaceClass === DFU_CLASS && alt.interfaceSubclass === DFU_SUBCLASS) {
        result.push({ interfaceNumber: intf.interfaceNumber, alternateSetting: alt.alternateSetting, name: alt.interfaceName });
      }
    }
  }
  return result;
}

// The DfuSe alternate setting for the internal flash; dfu-util's "-a 0".
function flashAlternate(configuration) {
  const alternates = dfuAlternates(configuration);
  return alternates.find((alt) => /^@Internal Flash/i.test(alt.name || '')) ||
    alternates.find((alt) => alt.alternateSetting === 0) || null;
}

// What the device list shows: the serial number tells boards apart, as dfu-util's "-S".
export function describeDevice(device) {
  const configuration = device.configuration || device.configurations?.[0];
  const alt = configuration && flashAlternate(configuration);
  const layout = alt && parseMemoryLayout(alt.name);
  const flash = layout?.regions.length
    ? layout.regions[layout.regions.length - 1].end - layout.regions[0].start : null;
  return {
    serial: device.serialNumber || '',
    product: device.productName || 'DFU',
    version: `${device.deviceVersionMajor ?? 0}.${device.deviceVersionMinor ?? 0}`,
    flashSize: flash,
  };
}

export const isDfuDevice = (device) => device.vendorId === DFU_VID && device.productId === DFU_PID;

//////////////////  image checks  //////////////////

function flashEnd(layout) {
  if (!layout) return FLASH_START + DEFAULT_FLASH_SIZE;
  let end = FLASH_START;
  for (const region of layout.regions) if (region.start <= end && region.end > end) end = region.end;
  return end;
}

// Each image starts with its vector table: the initial stack pointer and the reset handler.
// Checking them catches a wrong file, a .hex renamed to .bin, or the two files swapped.
function checkImage(label, data, start, end) {
  if (!(data instanceof Uint8Array) || data.length === 0) throw new Error(`${label}: soubor je prázdný`);
  if (data.length < 8) throw new Error(`${label}: soubor je příliš krátký`);
  const stack = readLe32(data, 0);
  const reset = readLe32(data, 4);
  if (!RAM_RANGES.some(([low, high]) => stack > low && stack <= high)) {
    throw new Error(`${label}: nezačíná tabulkou vektorů (počáteční SP ${hex32(stack)} není v RAM). ` +
      'Je to opravdu .bin soubor pro tuto desku?');
  }
  const handler = (reset & ~1) >>> 0;
  if (!(reset & 1) || handler < start || handler >= Math.min(start + data.length, end)) {
    const swapped = start === BOOTLOADER_ADDRESS ? handler >= APP_ADDRESS : handler < APP_ADDRESS;
    throw new Error(`${label}: reset vektor ${hex32(reset)} neukazuje do obrazu na ${hex32(start)}.` +
      (swapped ? ' Nejsou soubory bootloaderu a aplikace prohozené?' : ''));
  }
  if (start + data.length > end) {
    throw new Error(`${label}: ${data.length} B se od ${hex32(start)} nevejde, místo končí na ${hex32(end)}`);
  }
}

// For checking one file as soon as it is chosen; kind is 'bootloader' or 'app'.
export function checkLockControllerImage(kind, data, layout = null) {
  if (kind === 'bootloader') checkImage('Bootloader', data, BOOTLOADER_ADDRESS, METADATA_ADDRESS);
  else checkImage('Aplikace', data, APP_ADDRESS, flashEnd(layout));
}

// images: {bootloader: Uint8Array, app: Uint8Array}; layout: parseMemoryLayout() output or null.
// Returns the two segments to write, padded to whole double words with the erased value.
export function lockControllerSegments(images, layout = null) {
  checkImage('Bootloader', images.bootloader, BOOTLOADER_ADDRESS, METADATA_ADDRESS);
  checkImage('Aplikace', images.app, APP_ADDRESS, flashEnd(layout));
  const pad = (data) => {
    const padded = new Uint8Array(Math.ceil(data.length / WRITE_ALIGN) * WRITE_ALIGN).fill(ERASED_BYTE);
    padded.set(data);
    return padded;
  };
  return [
    { name: 'bootloader', address: BOOTLOADER_ADDRESS, data: pad(images.bootloader) },
    { name: 'aplikace', address: APP_ADDRESS, data: pad(images.app) },
  ];
}

function checkLayout(layout) {
  if (!layout) return;
  const first = layout.regions[0];
  if (!first || first.start !== FLASH_START || first.pageSize !== EXPECTED_PAGE_SIZE || !first.writable) {
    throw new Error(`Zařízení popisuje flash jako „${layout.name}“ s jiným rozložením, než má STM32L4 ` +
      `(začátek ${hex32(FLASH_START)}, stránky ${EXPECTED_PAGE_SIZE} B). Je to správná deska?`);
  }
}

//////////////////  DfuSe protocol  //////////////////

export class DfuSe {
  constructor(device) {
    this.device = device;
    this.interfaceNumber = 0;
    this.transferSize = DEFAULT_TRANSFER_SIZE;
    this.layout = null;
  }

  async open(log = () => {}) {
    try {
      await this.device.open();
      if (!this.device.configuration) await this.device.selectConfiguration(1);
      const alt = flashAlternate(this.device.configuration);
      if (!alt) throw new Error('zařízení nemá rozhraní DFU');
      this.interfaceNumber = alt.interfaceNumber;
      await this.device.claimInterface(alt.interfaceNumber);
      await this.device.selectAlternateInterface(alt.interfaceNumber, alt.alternateSetting);
      this.layout = parseMemoryLayout(alt.name);
      if (!this.layout) log(`Zařízení nepopisuje svou paměť (${alt.name || 'bez názvu'}), počítám s flash 256 kB`);
    } catch (err) {
      throw new Error(`Zařízení DFU nelze otevřít: ${err.message}. ${DRIVER_HINT}`);
    }
    this.transferSize = await this.readTransferSize();
  }

  // WebUSB transfers have no timeout of their own and would hang forever on a stuck device.
  async withTimeout(transfer, ms = USB_TIMEOUT_MS) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Zařízení DFU neodpovídá')), ms);
    });
    try {
      return await Promise.race([transfer, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // wTransferSize from the DFU functional descriptor, inside the configuration descriptor.
  async readTransferSize() {
    try {
      const setup = { requestType: 'standard', recipient: 'device', request: 6, value: 0x0200, index: 0 };
      const head = await this.withTimeout(this.device.controlTransferIn(setup, 9));
      if (head.status !== 'ok' || head.data.byteLength < 4) return DEFAULT_TRANSFER_SIZE;
      const total = head.data.getUint16(2, true);
      const full = await this.withTimeout(this.device.controlTransferIn(setup, total));
      if (full.status !== 'ok') return DEFAULT_TRANSFER_SIZE;
      const bytes = new Uint8Array(full.data.buffer, full.data.byteOffset, full.data.byteLength);
      for (let at = 0; at + 1 < bytes.length && bytes[at] > 0; at += bytes[at]) {
        if (bytes[at + 1] === DFU_FUNCTIONAL_DESCRIPTOR && bytes[at] >= 7) {
          const size = bytes[at + 5] | (bytes[at + 6] << 8);
          if (size >= 64) return size;
        }
      }
    } catch (err) {
      console.warn('DFU functional descriptor not read', err);
    }
    return DEFAULT_TRANSFER_SIZE;
  }

  setup(request, value = 0) {
    return { requestType: 'class', recipient: 'interface', request, value, index: this.interfaceNumber };
  }

  async requestOut(request, value, data, what) {
    const result = await this.withTimeout(this.device.controlTransferOut(this.setup(request, value), data));
    if (result.status !== 'ok') await this.fail(what, `požadavek odmítnut (${result.status})`);
  }

  async getStatus(timeoutMs = USB_TIMEOUT_MS) {
    const result = await this.withTimeout(this.device.controlTransferIn(this.setup(DFU_GETSTATUS), 6), timeoutMs);
    if (result.status !== 'ok' || result.data.byteLength < 6) throw new Error('Neplatná odpověď na DFU_GETSTATUS');
    const d = result.data;
    return {
      status: d.getUint8(0),
      pollTimeout: d.getUint8(1) | (d.getUint8(2) << 8) | (d.getUint8(3) << 16),
      state: d.getUint8(4),
    };
  }

  // Reads the device's own error, clears it so the device is usable again, and throws.
  async fail(what, detail) {
    let reason = detail;
    try {
      const { status, state } = await this.getStatus();
      if (status !== 0 || state === STATE_ERROR) {
        reason = `${STATUS_NAMES[status] || 'status ' + status}, ${STATE_NAMES[state] || 'state ' + state}`;
        await this.withTimeout(this.device.controlTransferOut(this.setup(DFU_CLRSTATUS)));
      }
    } catch (err) {
      console.warn('DFU status after failure not read', err);
    }
    throw new Error(`${what}: ${reason}`);
  }

  // Brings the device to dfuIDLE from wherever an earlier session left it.
  async ensureIdle() {
    let { state } = await this.getStatus();
    if (state === STATE_ERROR) {
      await this.requestOut(DFU_CLRSTATUS, 0, undefined, 'Vymazání chyby DFU');
      ({ state } = await this.getStatus());
    }
    if (state !== STATE_IDLE) {
      await this.requestOut(DFU_ABORT, 0, undefined, 'Přerušení DFU');
      ({ state } = await this.getStatus());
    }
    if (state !== STATE_IDLE) throw new Error(`Zařízení DFU není připravené (${STATE_NAMES[state] || state})`);
  }

  // After a download the device reports busy, does the work, then reports download idle.
  async waitWhileBusy(what, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { status, pollTimeout, state } = await this.getStatus(timeoutMs);
      if (status !== 0 || state === STATE_ERROR) await this.fail(what, `status ${status}`);
      if (state === STATE_DNLOAD_IDLE || state === STATE_IDLE) return;
      if (state !== STATE_DNBUSY) throw new Error(`${what}: nečekaný stav ${STATE_NAMES[state] || state}`);
      if (Date.now() > deadline) throw new Error(`${what}: zařízení je stále zaneprázdněné`);
      await sleep(Math.min(pollTimeout, MAX_POLL_WAIT_MS));
    }
  }

  async command(bytes, what, timeoutMs = USB_TIMEOUT_MS) {
    await this.requestOut(DFU_DNLOAD, 0, Uint8Array.from(bytes), what);
    await this.waitWhileBusy(what, timeoutMs);
  }

  setAddress(address) {
    return this.command([DFUSE_SET_ADDRESS, ...le32(address)], `Nastavení adresy ${hex32(address)}`);
  }

  massErase() {
    return this.command([DFUSE_ERASE], 'Mazání celé flash', ERASE_TIMEOUT_MS);
  }

  // As dfu-util: point at each chunk, then send it as block 2.
  async write(address, data) {
    await this.setAddress(address);
    await this.requestOut(DFU_DNLOAD, 2, data, `Zápis na ${hex32(address)}`);
    await this.waitWhileBusy(`Zápis na ${hex32(address)}`, WRITE_TIMEOUT_MS);
  }

  async abort() {
    await this.requestOut(DFU_ABORT, 0, undefined, 'Přerušení DFU');
  }

  // Block n (from 2) reads transferSize bytes at the address pointer + (n - 2) * transferSize.
  async upload(block, length) {
    const what = `Čtení bloku ${block}`;
    const result = await this.withTimeout(this.device.controlTransferIn(this.setup(DFU_UPLOAD, block), length));
    if (result.status !== 'ok') await this.fail(what, `požadavek odmítnut (${result.status})`);
    if (result.data.byteLength !== length) throw new Error(`${what}: vráceno ${result.data.byteLength} B z ${length} B`);
    return new Uint8Array(result.data.buffer, result.data.byteOffset, length);
  }

  // As dfu-util's ":leave": a zero-length download makes the ROM jump to the address pointer.
  // The device drops off the bus while answering, so errors here mean nothing.
  async leave(address) {
    await this.setAddress(address);
    try {
      await this.withTimeout(this.device.controlTransferOut(this.setup(DFU_DNLOAD, 2), new Uint8Array(0)));
      await this.getStatus();
    } catch (err) {
      console.warn('DFU leave reply lost', err);
    }
  }

  async close() {
    try {
      await this.device.releaseInterface(this.interfaceNumber);
    } catch (err) {
      console.warn('DFU interface release failed', err);
    }
    await this.device.close().catch(() => {});
  }
}

//////////////////  flash sequence  //////////////////

// device: a USBDevice in ST's ROM DFU bootloader (from navigator.usb)
// images: {bootloader: Uint8Array, app: Uint8Array}, the contents of bootloader.bin and LOCK_CTRL-SW.bin
// options: {log(message), progress(phase, done, total), leave: true}
export async function flashLockController(device, images, options = {}) {
  const log = options.log || (() => {});
  const progress = options.progress || (() => {});
  const dfu = new DfuSe(device);
  const info = describeDevice(device);
  let left = false;

  log(`Otevírám ${info.product}, sériové číslo ${info.serial || '(žádné)'}, verze bootloaderu ${info.version}`);
  await dfu.open(log);
  try {
    if (dfu.layout) log(`Paměť: ${dfu.layout.name.trim()}, ${(flashEnd(dfu.layout) - FLASH_START) / 1024} kB`);
    checkLayout(dfu.layout);
    const segments = lockControllerSegments(images, dfu.layout);
    const total = segments.reduce((sum, segment) => sum + segment.data.length, 0);
    log(`Velikost přenosu ${dfu.transferSize} B`);

    await dfu.ensureIdle();

    log('Mažu celou flash (mass erase)');
    progress('erase', 0, 1);
    await dfu.massErase();
    progress('erase', 1, 1);

    let done = 0;
    for (const { name, address, data } of segments) {
      log(`Zapisuji ${name}: ${data.length} B na ${hex32(address)}`);
      for (let offset = 0; offset < data.length; offset += dfu.transferSize) {
        const chunk = data.subarray(offset, Math.min(offset + dfu.transferSize, data.length));
        await dfu.write(address + offset, chunk);
        done += chunk.length;
        progress('write', done, total);
      }
    }

    done = 0;
    for (const { name, address, data } of segments) {
      log(`Ověřuji ${name}`);
      await dfu.setAddress(address);
      await dfu.abort();
      for (let offset = 0, block = 2; offset < data.length; offset += dfu.transferSize, block++) {
        const length = Math.min(dfu.transferSize, data.length - offset);
        const actual = await dfu.upload(block, length);
        for (let i = 0; i < length; i++) {
          if (actual[i] !== data[offset + i]) {
            throw new Error(`Ověření selhalo (${name}) na adrese ${hex32(address + offset + i)}`);
          }
        }
        done += length;
        progress('verify', done, total);
      }
      await dfu.abort();
    }

    if (options.leave !== false) {
      log(`Opouštím DFU, start z ${hex32(BOOTLOADER_ADDRESS)}`);
      await dfu.leave(BOOTLOADER_ADDRESS);
      left = true;
    }
    log('Hotovo');
    return { bytes: total, serial: info.serial, left };
  } catch (err) {
    if (!left) await dfu.abort().catch(() => {});
    throw err;
  } finally {
    await dfu.close();
  }
}
