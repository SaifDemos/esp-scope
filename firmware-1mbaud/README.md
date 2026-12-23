# ESP-SDR firmware at 1 Mbaud (classic ESP32)

For boards whose USB adapter is an **original CP2102**, which tops out near
1 Mbaud. The packaged firmware starts at 2 Mbaud, so on these boards the viewer
shows **SDR synchronization failed** or **Invalid serial transport response**.

This is for the **classic ESP32 only** (not S2, S3, C3 or other chips). It was
tested on a 38-pin board with an ESP32-D0WD-V3, 4 MB flash and a 40 MHz crystal.

## Flash it

Download [esp-sdr-esp32-1mbaud.bin](esp-sdr-esp32-1mbaud.bin), close anything
using the serial port (including the viewer), then run:

```sh
sudo pacman -S esptool          # Arch; elsewhere: pip install esptool
esptool --chip esp32 --port /dev/ttyUSB0 write_flash 0x0 esp-sdr-esp32-1mbaud.bin
```

Your port may differ (`COM3` on Windows, `/dev/cu.*` on macOS). This replaces
the program on the board. If flashing does not start, hold **BOOT** while the
command connects.

Then open [ESP Scope](https://saifdemos.github.io/esp-scope/) and click
**Connect ESP-SDR**. The header should show **1 MBaud**.

Check the download with `sha256sum esp-sdr-esp32-1mbaud.bin`:

    25cda36648b1bca4f95bbb12e94552a50970e1d9d35f78e1939f58a66773e882

## Source and license

The image is [ESP-SDR](https://github.com/ESPARGOS/esp-sdr) by ESPARGOS,
licensed GPL-3.0-or-later (see [LICENSE](LICENSE)), with one setting changed
(see [uart-1mbaud.patch](uart-1mbaud.patch)). It was built from:

- ESP-SDR commit `3ab3b65bb62f2d9427ee33c2c3b627427e729294`
- ESP-IDF commit `25fe69f946311abdaf9ad56591f25fedbc20ac98`

It includes ESP-DSP and ESP-IDF components under their own licenses. To build it
yourself, check out those commits, apply the patch and run
`idf.py set-target esp32 build`.
