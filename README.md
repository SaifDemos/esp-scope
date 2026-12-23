# ESP Scope

A browser spectrum viewer and LTE cell scanner for ESP32 boards. Receive only.

## [▶ Open ESP Scope](https://saifdemos.github.io/esp-scope/)

Nothing to install on your computer: plug in the board, open the page and click
**Connect ESP-SDR**.

![Live spectrum and waterfall of an LTE carrier](docs/spectrum-waterfall.png)

![Panorama sweep from 2100 to 2200 MHz](docs/panorama-sweep.png)

## Features added

| Feature | What it does |
|---|---|
| LTE cell scan | Finds FDD and TDD cells and reads cell ID, bandwidth, antenna ports and frame number from the MIB |
| Panorama sweep | Stitches several captures into one wide view, once or repeatedly |
| Frequency memories | Saves frequencies with their settings, with JSON import and export |
| Sonification | Turns the spectrum into sound (not radio demodulation) |
| Themes | Dark blue interface and a purple or classic waterfall |
| Settings panel | Hides to give the plots more room (press S) |
| 1 Mbaud adapters | Connects to boards with an original CP2102 |

The live spectrum, waterfall, tuning, gain, bandwidth and GPIO controls and the
firmware installer come from ESP-WebSDR.

## What you need

- An ESP32 board supported by
  [ESP-SDR](https://github.com/ESPARGOS/esp-sdr) and a USB **data** cable
- Chrome, Edge, or another browser with WebSerial or WebUSB
- The ESP-SDR firmware on the board. **Flash Firmware…** in the connect menu
  installs it.

## Old CP2102 adapter?

If your classic ESP32 shows **SDR synchronization failed** or **Invalid serial
transport response**, its adapter is probably an original CP2102, which cannot
run at 2 Mbaud. Flash the [1 Mbaud firmware](firmware-1mbaud/) instead of the
packaged one.

Tested on a classic ESP32 (38-pin, CP2102). The cell scan records short separate
bursts, so it takes minutes, especially on TDD. Parts of this code are
AI-generated.

ESP Scope is a modified version of
[ESP-WebSDR](https://github.com/ESPARGOS/esp-web-sdr) by ESPARGOS
(Florian Euchner, Zoltan Doczi and contributors), changed in December 2026.
It is an independent project, not affiliated with or endorsed by ESPARGOS.

## Run it locally

```sh
git clone https://github.com/SaifDemos/esp-scope
cd esp-scope
python -m http.server 8000 --bind 127.0.0.1
```

Open http://localhost:8000.

## Troubleshooting

**The board isn't listed (Windows/macOS):** a USB-to-UART bridge may need its
manufacturer's driver. Espressif's
[serial connection guide](https://docs.espressif.com/projects/esp-idf/en/release-v5.5/esp32h2/get-started/establish-serial-connection.html)
links to the common ones.

**The port is listed but won't open (Linux):** your user needs access to the
serial device (`/dev/ttyACM0` for native USB, `/dev/ttyUSB0` for bridges).
Add yourself to the serial group (`uucp` on Arch), then log out and back in:

```sh
sudo usermod -aG dialout "$USER"
```

For native Espressif USB ports, a udev rule also works:
`SUBSYSTEM=="tty", ATTRS{idVendor}=="303a", TAG+="uaccess"` in
`/etc/udev/rules.d/70-esp-scope.rules`, then `sudo udevadm control --reload-rules`
and reconnect the board.

**"The device has been lost" right after connecting (Linux):** a program that
used the port before, such as esptool, `idf.py monitor` or anything else built
on pyserial, left it in a mode that Chrome misreads as a disconnect. Reset the
port, or unplug and replug the board:

```sh
stty -F /dev/ttyUSB0 min 1
```

**WebUSB says "Unable to claim interface":** the operating system's driver
owns the port. Use WebSerial instead; see
[USB transport notes](docs/usb-transport.md#chromium-on-desktop-linux-unable-to-claim-interface).

**Flashing fails to enter the bootloader:** hold BOOT, tap RESET, release BOOT
and connect again. Adapters with only TX/RX wired (no DTR/RTS) always need
this, and need a manual reset after flashing.

**Transfer errors on a UART bridge:** some bridges (often CH340) can't keep up
with 2 Mbaud. Use **Switch to 1 Mbaud** in the viewer when it suggests it.

**ESP32-C2 boards:** the packaged firmware is for the common 26 MHz crystal;
the installer checks this before writing.

**Selecting the device again:** after a firmware change that changes the
board's USB identity, pick it again in the viewer.

## License

GPL-3.0-or-later, the same as ESP-WebSDR; see [LICENSE](LICENSE). Bundled
third-party code keeps its own license: see `flasher/vendor/` and `fonts.css`.
