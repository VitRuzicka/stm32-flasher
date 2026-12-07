# STM32 browser flashers

Two pages that flash STM32 microcontrollers from Chrome or Edge, with nothing to install. They use WebUSB and run entirely in the browser: firmware files are read locally and never uploaded anywhere.

- `index.html`: STM32L051 through an ST-Link V2.
- `lock_controller.html`: the lock controller board (STM32L433) through ST's built-in USB DFU bootloader.

WebUSB only works on HTTPS or localhost. GitHub Pages provides HTTPS.

# STM32L051 through an ST-Link V2 (`index.html`)

Flashes an STM32L051 through an ST-Link V2 (or clone, USB ID 0483:3748), using SWD.

## How it works
It resets and halts the core, checks the chip ID and read protection, erases only the pages the image uses, programs word by word, reads everything back to verify, then resets into the application. A 60 kB image takes about 80 seconds.

## Requirements
- Wiring: SWDIO to PA13, SWCLK to PA14, GND to GND, with the MCU powered. NRST is not used.
- On Windows the ST-Link must use the WinUSB driver (ST's driver or Zadig). On Linux the user needs a udev rule granting access to the device.
- Only one program can hold the ST-Link, so close OpenOCD before flashing.

# Lock controller through USB DFU (`lock_controller.html`)

Installs the CAN bootloader and the application on a lock controller board through its USB port. It talks to the bootloader in the STM32's ROM (USB DFU, USB ID 0483:df11, shown as "STM32 BOOTLOADER"), so no probe is needed. Later updates go over CAN, not through this page.

## How it works
1. Lists the DFU devices the browser may use, by USB serial number, so several boards can be attached at once. "Přidat zařízení…" (add device) grants the browser access to a new one, once per chip.
2. Checks both files before touching the board. Each must start with a vector table that fits its slot, which catches a wrong file or the two files swapped.
3. Mass-erases the whole flash.
4. Writes `bootloader.bin` at 0x08000000 and `LOCK_CTRL-SW.bin` at 0x08004000. The 2 KB metadata page at 0x08003800 stays blank, and the CAN bootloader then starts the application.
5. Reads both images back and compares them.
6. Leaves DFU and starts the CAN bootloader at 0x08000000.

## Flash layout
| Address | Size | Content |
|---|---|---|
| 0x08000000 | 14 KB | CAN bootloader, `bootloader.bin` |
| 0x08003800 | 2 KB | metadata page, left blank |
| 0x08004000 | up to 240 KB | application, `LOCK_CTRL-SW.bin` |

## Before flashing
- Take the board off the CAN bus. The ROM bootloader also listens on CAN.
- Enter DFU: hold SW3 (BOOT0) and press reset. A blank MCU enters DFU by itself.
- Connect the board's USB port.
- After flashing, power cycle the board: disconnect both USB and power. A chip that was blank keeps starting the ROM bootloader after a reset until it is power cycled.

## USB access, per OS
The page and dfu-util both need the same access to the DFU device.

### Windows: WinUSB driver through Zadig
Windows gives "STM32 BOOTLOADER" either no driver or ST's own, and neither the browser nor dfu-util can use those. Install WinUSB once per PC:
1. Put a board in DFU and connect it.
2. Download Zadig from https://zadig.akeo.ie/ and run it.
3. Options → List All Devices, then pick "STM32 BOOTLOADER" (USB ID 0483 DF11).
4. Pick "WinUSB" as the target driver and click Install Driver (or Replace Driver).

STM32CubeProgrammer may no longer see the device in DFU mode afterwards, until ST's driver is reinstalled.

### Linux: udev rule
```bash
echo 'SUBSYSTEM=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="df11", MODE="0660", TAG+="uaccess"' | sudo tee /etc/udev/rules.d/50-stm32-dfu.rules
sudo udevadm control --reload-rules && sudo udevadm trigger
```
Then reconnect the board.

### macOS
Nothing to install.

## Fallback: dfu-util from the command line
The page does what these open-source dfu-util commands do.

Getting dfu-util:
- Windows: the binaries from https://dfu-util.sourceforge.net/releases/ (add the folder to PATH), or `pacman -S mingw-w64-x86_64-dfu-util` in MSYS2. It also needs the WinUSB driver above.
- Linux: `sudo apt install dfu-util` (or your distribution's package), plus the udev rule above.
- macOS: `brew install dfu-util`.

Flashing (bash, also Git Bash on Windows):
```bash
# List DFU devices. The serial="..." field tells boards apart.
dfu-util -l

SERIAL=2064356B5652   # from dfu-util -l
# Mass-erase and write the bootloader. The device stays in DFU.
dfu-util -S "$SERIAL" -a 0 -s 0x08000000:mass-erase:force -D bootloader.bin
# Write the application and leave DFU.
dfu-util -S "$SERIAL" -a 0 -s 0x08004000:leave -D LOCK_CTRL-SW.bin
```
With one board attached, `-S` can be left out. `:leave` jumps straight into the application. Power cycle the board afterwards either way.

To verify from the command line, read an image back before leaving DFU and compare it. For example, for the bootloader:
```bash
rm -f readback.bin   # dfu-util will not overwrite it
dfu-util -S "$SERIAL" -a 0 -s 0x08000000:$(stat -c %s bootloader.bin) -U readback.bin && cmp bootloader.bin readback.bin
```

# Tests (no hardware needed)
```
node --test test/test_stm32_flasher.mjs test/test_stm32_dfu.mjs
```
The tests run each flasher against a simulated device: an ST-Link V2 with an STM32L051, and ST's ROM DFU bootloader with an STM32L433.
