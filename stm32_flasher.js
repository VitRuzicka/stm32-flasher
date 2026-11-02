// STM32L051 flasher: drives an ST-Link V2 (including clones) over WebUSB and programs the flash through SWD.
// Contains no DOM code, so test/test_stm32_flasher.mjs can run it against a simulated probe.

export const STLINK_VID = 0x0483;
export const STLINK_V2_PID = 0x3748;
const EP_IN = 1;
const EP_OUT = 2;
const CMD_SIZE = 16;
const USB_TIMEOUT_MS = 3000;

const CMD_GET_VERSION = 0xf1;
const CMD_DEBUG = 0xf2;
const CMD_DFU = 0xf3;
const CMD_SWIM = 0xf4;
const CMD_GET_MODE = 0xf5;
const DFU_EXIT = 0x07;
const SWIM_EXIT = 0x01;
const DEBUG_EXIT = 0x21;
const DEBUG_READMEM_32 = 0x07;
const DEBUG_ENTER = 0x30;
const DEBUG_ENTER_SWD = 0xa3;
const DEBUG_READ_IDCODES = 0x31;
const DEBUG_READ_REG = 0x36;
const DEBUG_WRITE_REG = 0x35;
const DEBUG_RW_STATUS = 0x3b;
const DEBUG_SWD_SET_FREQ = 0x43;
const DEBUG_INIT_AP = 0x4b;
const MODE_DFU = 0;
const MODE_MASS = 1;
const MODE_DEBUG = 2;
const MODE_SWIM = 3;
const STATUS_OK = 0x80;
const STATUS_AP_WAIT = 0x10;
const STATUS_DP_WAIT = 0x14;
const WAIT_RETRIES = 20;
const MIN_JTAG_VERSION = 11; // the first version with the V2 debug API
const FREQ_VERSION = 22; // the first version that can change the SWD clock
const INIT_AP_VERSION = 28; // from here on the access port must be opened before use, as OpenOCD does
const SWD_DIVISOR_240KHZ = 15; // the chip runs from 2 MHz MSI after reset, so stay slow

const DHCSR = 0xe000edf0;
const DEMCR = 0xe000edfc;
const AIRCR = 0xe000ed0c;
const DHCSR_KEY = 0xa05f0000;
const C_DEBUGEN = 1 << 0;
const C_HALT = 1 << 1;
const S_HALT = 1 << 17;
const VC_CORERESET = 1 << 0;
const AIRCR_SYSRESET = 0x05fa0004;

const RCC_APB2ENR = 0x40021034;
const RCC_DBGEN = 1 << 22;
const DBGMCU_IDCODE = 0x40015800;
const DBGMCU_APB1_FZ = 0x40015808;
const FREEZE_WATCHDOGS = (1 << 11) | (1 << 12);
const FLASH_SIZE_REG = 0x1ff8007c; // low 16 bits: flash size in KB

const FLASH_PECR = 0x40022004;
const FLASH_PEKEYR = 0x4002200c;
const FLASH_PRGKEYR = 0x40022010;
const FLASH_SR = 0x40022018;
const FLASH_OBR = 0x4002201c;
const PEKEYS = [0x89abcdef, 0x02030405];
const PRGKEYS = [0x8c9daebf, 0x13141516];
const PECR_PELOCK = 1 << 0;
const PECR_PRGLOCK = 1 << 1;
const PECR_PROG = 1 << 3;
const PECR_ERASE = 1 << 9;
const SR_BSY = 1 << 0;
const SR_WRPERR = 1 << 8;
const SR_PGAERR = 1 << 9;
const SR_SIZERR = 1 << 10;
const SR_NOTZEROERR = 1 << 16;
const SR_FWWERR = 1 << 17;
const SR_ERRORS = SR_WRPERR | SR_PGAERR | SR_SIZERR | SR_NOTZEROERR | SR_FWWERR;
const SR_CLEAR_ALL = 0x00033f02; // every write-one-to-clear flag, including EOP and OPTVERR
const RDP_LEVEL_0 = 0xaa;
const FLASH_BUSY_TIMEOUT_MS = 500;

export const STM32L05X_DEV_ID = 0x417;
export const FLASH_BASE = 0x08000000;
export const FLASH_MAX_SIZE = 64 * 1024;
export const PAGE_SIZE = 128;
const ERASED_BYTE = 0x00; // unlike most STM32s, erased L0 flash reads as 0x00
const READ_BLOCK_SIZE = 1024; // ST-Link limit, and blocks must not cross a 1 KB boundary
const PROGRESS_STEP_BYTES = 256;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex32 = (value) => '0x' + (value >>> 0).toString(16).toUpperCase().padStart(8, '0');
const le32 = (value) => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
const readLe32 = (bytes, offset) =>
  (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;

const NO_TARGET_HINT = 'Zkontrolujte SWDIO, SWCLK, GND a napájení MCU. Pokud firmware vypíná SWD nebo uspává MCU, ' +
  'držte reset a uvolněte ho hned po kliknutí na nahrání.';

//////////////////  firmware file parsing  //////////////////

// Returns a list of {address, data} chunks in file order.
export function parseIntelHex(text) {
  const chunks = [];
  let base = 0;
  let sawEof = false;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && !sawEof; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const fail = (why) => { throw new Error(`HEX soubor, řádek ${i + 1}: ${why}`); };
    if (line[0] !== ':' || line.length < 11 || line.length % 2 === 0 || /[^0-9a-fA-F]/.test(line.slice(1))) {
      fail('neplatný formát');
    }
    const bytes = new Uint8Array((line.length - 1) / 2);
    for (let b = 0; b < bytes.length; b++) bytes[b] = parseInt(line.substr(1 + b * 2, 2), 16);
    const count = bytes[0];
    if (bytes.length !== count + 5) fail('nesouhlasí délka záznamu');
    if (bytes.reduce((sum, b) => sum + b, 0) & 0xff) fail('chybný kontrolní součet');
    const offset = (bytes[1] << 8) | bytes[2];
    const type = bytes[3];
    const data = bytes.subarray(4, 4 + count);
    if (type === 0x00) chunks.push({ address: base + offset, data: data.slice() });
    else if (type === 0x01) sawEof = true;
    else if (type === 0x02) base = ((data[0] << 8) | data[1]) * 16;
    else if (type === 0x04) base = ((data[0] << 8) | data[1]) * 65536;
    else if (type !== 0x03 && type !== 0x05) fail(`neznámý typ záznamu ${type}`);
  }
  if (!sawEof) throw new Error('HEX soubor je neúplný (chybí koncový záznam)');
  return chunks;
}

// Merges chunks into sorted, contiguous, word-aligned segments (the flash is programmed
// in whole words) and rejects anything that would not fit in the flash.
export function buildImage(chunks, flashSize = FLASH_MAX_SIZE) {
  const flashEnd = FLASH_BASE + flashSize;
  const words = new Map();
  for (const { address, data } of chunks) {
    if (data.length === 0) continue;
    if (address < FLASH_BASE || address + data.length > flashEnd) {
      throw new Error(`Data na adrese ${hex32(address)} (${data.length} B) jsou mimo flash ` +
        `${hex32(FLASH_BASE)}–${hex32(flashEnd - 1)}`);
    }
    data.forEach((byte, i) => {
      const at = address + i;
      const wordAddress = at - (at % 4);
      if (!words.has(wordAddress)) words.set(wordAddress, new Uint8Array(4).fill(ERASED_BYTE));
      words.get(wordAddress)[at % 4] = byte;
    });
  }
  if (words.size === 0) throw new Error('Soubor neobsahuje žádná data');

  const segments = [];
  let start = null;
  let parts = [];
  const finishSegment = () => {
    const data = new Uint8Array(parts.length * 4);
    parts.forEach((word, i) => data.set(word, i * 4));
    segments.push({ address: start, data });
  };
  for (const address of [...words.keys()].sort((a, b) => a - b)) {
    if (start !== null && address !== start + parts.length * 4) {
      finishSegment();
      start = null;
      parts = [];
    }
    if (start === null) start = address;
    parts.push(words.get(address));
  }
  finishSegment();
  return segments;
}

export function imagePages(segments) {
  const pages = new Set();
  for (const { address, data } of segments) {
    const first = Math.floor((address - FLASH_BASE) / PAGE_SIZE);
    const last = Math.floor((address + data.length - 1 - FLASH_BASE) / PAGE_SIZE);
    for (let page = first; page <= last; page++) pages.add(page);
  }
  return [...pages].sort((a, b) => a - b);
}

//////////////////  ST-Link USB protocol  //////////////////

export class StLink {
  constructor(device) {
    this.device = device;
    this.jtagVersion = 0;
  }

  async open() {
    try {
      await this.device.open();
      if (!this.device.configuration) await this.device.selectConfiguration(1);
      await this.device.claimInterface(0);
    } catch (err) {
      throw new Error('ST-Link nelze otevřít. Zavřete OpenOCD a další programy, které ho používají, ' +
        `a ověřte, že má ovladač WinUSB. (${err.message})`);
    }
  }

  // WebUSB transfers have no timeout of their own and would hang forever on a stuck probe.
  async withTimeout(transfer) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('ST-Link neodpovídá')), USB_TIMEOUT_MS);
    });
    try {
      return await Promise.race([transfer, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async transact(bytes, replyLength = 0) {
    const frame = new Uint8Array(CMD_SIZE);
    frame.set(bytes);
    await this.withTimeout(this.device.transferOut(EP_OUT, frame));
    if (replyLength === 0) return new Uint8Array(0);
    const result = await this.withTimeout(this.device.transferIn(EP_IN, replyLength));
    if (result.status !== 'ok' || result.data.byteLength < replyLength) {
      throw new Error('Neplatná odpověď z ST-Linku');
    }
    return new Uint8Array(result.data.buffer, result.data.byteOffset, replyLength);
  }

  // Sends a debug command and repeats it while the target's bus reports WAIT.
  async debugCommand(bytes, replyLength, what) {
    for (let attempt = 0; attempt < WAIT_RETRIES; attempt++) {
      const reply = await this.transact([CMD_DEBUG, ...bytes], replyLength);
      if (reply[0] === STATUS_OK) return reply;
      if (reply[0] !== STATUS_AP_WAIT && reply[0] !== STATUS_DP_WAIT) {
        throw new Error(`${what}: ST-Link vrátil chybu 0x${reply[0].toString(16)}`);
      }
      await sleep(1);
    }
    throw new Error(`${what}: cílové MCU je stále zaneprázdněné`);
  }

  async connect() {
    const version = await this.transact([CMD_GET_VERSION], 6);
    const packed = (version[0] << 8) | version[1];
    this.jtagVersion = (packed >> 6) & 0x3f;
    if (this.jtagVersion < MIN_JTAG_VERSION) {
      throw new Error(`Firmware ST-Linku (J${this.jtagVersion}) je příliš starý`);
    }

    const [mode] = await this.transact([CMD_GET_MODE], 2);
    if (mode === MODE_DFU || mode === MODE_MASS) await this.transact([CMD_DFU, DFU_EXIT]);
    else if (mode === MODE_SWIM) await this.transact([CMD_SWIM, SWIM_EXIT]);
    else if (mode === MODE_DEBUG) await this.transact([CMD_DEBUG, DEBUG_EXIT]);

    if (this.jtagVersion >= FREQ_VERSION) {
      await this.transact([CMD_DEBUG, DEBUG_SWD_SET_FREQ, SWD_DIVISOR_240KHZ, 0], 2);
    }

    try {
      await this.debugCommand([DEBUG_ENTER, DEBUG_ENTER_SWD], 2, 'Připojení přes SWD');
      const ids = await this.debugCommand([DEBUG_READ_IDCODES], 12, 'Čtení IDCODE');
      const idcode = readLe32(ids, 4);
      if (idcode === 0 || idcode === 0xffffffff) throw new Error('MCU neodpovídá');
      if (this.jtagVersion >= INIT_AP_VERSION) {
        await this.debugCommand([DEBUG_INIT_AP, 0], 2, 'Otevření AP');
      }
      return { jtagVersion: this.jtagVersion, idcode };
    } catch (err) {
      throw new Error(`${err.message}. ${NO_TARGET_HINT}`);
    }
  }

  async readReg(address) {
    const reply = await this.debugCommand([DEBUG_READ_REG, ...le32(address)], 8, `Čtení ${hex32(address)}`);
    return readLe32(reply, 4);
  }

  async writeReg(address, value) {
    await this.debugCommand([DEBUG_WRITE_REG, ...le32(address), ...le32(value)], 2, `Zápis na ${hex32(address)}`);
  }

  async readMem(address, length) {
    const data = await this.transact([CMD_DEBUG, DEBUG_READMEM_32, ...le32(address), length & 0xff, length >> 8], length);
    const copy = Uint8Array.from(data);
    await this.debugCommand([DEBUG_RW_STATUS], 2, `Čtení z ${hex32(address)}`);
    return copy;
  }

  async close() {
    try {
      await this.transact([CMD_DEBUG, DEBUG_EXIT]);
      await this.device.releaseInterface(0);
    } catch (err) {
      console.warn('ST-Link close failed', err);
    }
    await this.device.close().catch(() => {});
  }
}

//////////////////  target and flash control  //////////////////

async function resetAndHalt(stlink) {
  await stlink.writeReg(DHCSR, DHCSR_KEY | C_DEBUGEN | C_HALT);
  await stlink.writeReg(DEMCR, VC_CORERESET);
  // The system reset can tear down the SWD reply; the DHCSR poll below is what counts.
  await stlink.writeReg(AIRCR, AIRCR_SYSRESET).catch((err) => console.warn('target reset reply lost', err));
  await sleep(20);
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await stlink.readReg(DHCSR)) & S_HALT) break;
    if (attempt === 49) throw new Error('MCU se nepodařilo zastavit');
    await sleep(10);
  }
  // A running watchdog would otherwise reset the chip in the middle of programming.
  await stlink.writeReg(RCC_APB2ENR, (await stlink.readReg(RCC_APB2ENR)) | RCC_DBGEN);
  await stlink.writeReg(DBGMCU_APB1_FZ, FREEZE_WATCHDOGS);
}

// Best effort: the system reset usually tears down the SWD reply, so its status means nothing.
async function resetAndRun(stlink) {
  try {
    await stlink.writeReg(DEMCR, 0);
    await stlink.writeReg(DHCSR, DHCSR_KEY);
    await stlink.writeReg(AIRCR, AIRCR_SYSRESET);
  } catch (err) {
    console.warn('target reset failed', err);
  }
}

async function readFlashSize(stlink, log) {
  const kilobytes = (await stlink.readReg(FLASH_SIZE_REG)) & 0xffff;
  if (kilobytes >= 8 && kilobytes <= FLASH_MAX_SIZE / 1024) return kilobytes * 1024;
  log(`Neplatná velikost flash (${kilobytes} kB), počítám s ${FLASH_MAX_SIZE / 1024} kB`);
  return FLASH_MAX_SIZE;
}

async function waitForFlash(stlink, what) {
  const deadline = Date.now() + FLASH_BUSY_TIMEOUT_MS;
  for (;;) {
    const status = await stlink.readReg(FLASH_SR);
    if (!(status & SR_BSY)) {
      if (status & SR_ERRORS) {
        const reason = status & SR_WRPERR ? ' (stránka je chráněna WRP)' : '';
        throw new Error(`${what}: chyba flash, FLASH_SR=${hex32(status)}${reason}`);
      }
      return;
    }
    if (Date.now() > deadline) throw new Error(`${what}: flash je stále zaneprázdněná`);
  }
}

async function unlockFlash(stlink) {
  await stlink.writeReg(FLASH_SR, SR_CLEAR_ALL);
  for (const key of PEKEYS) await stlink.writeReg(FLASH_PEKEYR, key);
  for (const key of PRGKEYS) await stlink.writeReg(FLASH_PRGKEYR, key);
  if ((await stlink.readReg(FLASH_PECR)) & (PECR_PELOCK | PECR_PRGLOCK)) {
    throw new Error('Flash se nepodařilo odemknout');
  }
}

//////////////////  flash sequence  //////////////////

// device: a USBDevice from navigator.usb.requestDevice
// chunks: output of parseIntelHex, or a single {address, data} for a .bin file
// options: {log(message), progress(phase, done, total)}
export async function flashFirmware(device, chunks, options = {}) {
  const log = options.log || (() => {});
  const progress = options.progress || (() => {});
  const stlink = new StLink(device);

  await stlink.open();
  try {
    log('Připojuji se k ST-Linku');
    const { jtagVersion, idcode } = await stlink.connect();
    log(`ST-Link V2 J${jtagVersion}, SWD IDCODE ${hex32(idcode)}`);

    try {
      await resetAndHalt(stlink);

      const devId = (await stlink.readReg(DBGMCU_IDCODE)) & 0xfff;
      if (devId !== STM32L05X_DEV_ID) {
        throw new Error(`Připojené MCU má ID 0x${devId.toString(16)}, očekávám STM32L05x (0x${STM32L05X_DEV_ID.toString(16)})`);
      }
      const rdp = (await stlink.readReg(FLASH_OBR)) & 0xff;
      if (rdp !== RDP_LEVEL_0) {
        throw new Error(`Flash je chráněna proti čtení (RDP 0x${rdp.toString(16)}), nahrávání je zablokované`);
      }
      const flashSize = await readFlashSize(stlink, log);
      log(`Nalezeno STM32L05x, flash ${flashSize / 1024} kB`);

      const segments = buildImage(chunks, flashSize);
      const totalBytes = segments.reduce((sum, segment) => sum + segment.data.length, 0);
      const pages = imagePages(segments);

      await unlockFlash(stlink);

      log(`Mažu ${pages.length} stránek`);
      await stlink.writeReg(FLASH_PECR, PECR_ERASE | PECR_PROG);
      for (let i = 0; i < pages.length; i++) {
        await stlink.writeReg(FLASH_BASE + pages[i] * PAGE_SIZE, 0);
        await waitForFlash(stlink, `Mazání stránky ${pages[i]}`);
        progress('erase', i + 1, pages.length);
      }
      await stlink.writeReg(FLASH_PECR, 0);

      log(`Zapisuji ${totalBytes} B`);
      let done = 0;
      for (const { address, data } of segments) {
        for (let offset = 0; offset < data.length; offset += 4) {
          await stlink.writeReg(address + offset, readLe32(data, offset));
          await waitForFlash(stlink, `Zápis na ${hex32(address + offset)}`);
          done += 4;
          if (done % PROGRESS_STEP_BYTES === 0 || done === totalBytes) progress('write', done, totalBytes);
        }
      }

      log('Ověřuji zápis');
      done = 0;
      for (const { address, data } of segments) {
        let offset = 0;
        while (offset < data.length) {
          const at = address + offset;
          const length = Math.min(READ_BLOCK_SIZE - (at % READ_BLOCK_SIZE), data.length - offset);
          const actual = await stlink.readMem(at, length);
          for (let i = 0; i < length; i++) {
            if (actual[i] !== data[offset + i]) throw new Error(`Ověření selhalo na adrese ${hex32(at + i)}`);
          }
          offset += length;
          done += length;
          progress('verify', done, totalBytes);
        }
      }

      log('Hotovo, spouštím aplikaci');
      return { bytes: totalBytes, pages: pages.length };
    } finally {
      // Also on failure, so the chip is not left halted; a reset relocks the flash too.
      await resetAndRun(stlink);
    }
  } finally {
    await stlink.close();
  }
}
