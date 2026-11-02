# STM32L051 browser flasher

Flashes an STM32L051 through an ST-Link V2 (or clone, USB ID 0483:3748) from Chrome or Edge, with nothing to install. It uses WebUSB and SWD, and runs entirely in the browser: the firmware file is never uploaded anywhere.

## How it works
It resets and halts the core, checks the chip ID and read protection, erases only the pages the image uses, programs word by word, reads everything back to verify, then resets into the application. A 60 kB image takes about 80 seconds.

## Requirements
- Wiring: SWDIO to PA13, SWCLK to PA14, GND to GND, with the MCU powered. NRST is not used.
- On Windows the ST-Link must use the WinUSB driver (ST's driver or Zadig). On Linux the user needs a udev rule granting access to the device.
- Only one program can hold the ST-Link, so close OpenOCD before flashing.
- WebUSB only works on HTTPS or localhost. GitHub Pages provides HTTPS.

## Tests (no hardware needed)
```
node --test test/test_stm32_flasher.mjs
```
