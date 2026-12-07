[![linux ci](https://github.com/realcgcristi/quiera-island-linux/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/realcgcristi/quiera-island-linux/actions/workflows/ci.yml)
[![linux x86-64 downloads](https://img.shields.io/badge/download-linux%20x86--64-7c3aed)](https://github.com/realcgcristi/quiera-island-linux/releases/latest)
[![gpl-3.0 license](https://img.shields.io/badge/license-GPL--3.0-6d28d9)](LICENSE)

# ![quiera island for linux community edition](docs/images/readme-hero.png)

a little island at the top of your screen for music, timers, notes, files, and whatever your coding agents are up to. this is a community linux port of [quiera island](https://github.com/quierapro/quiera-island), with the original look and linux integrations underneath.

[download the linux build](https://github.com/realcgcristi/quiera-island-linux/releases) · [contributions welcome](CONTRIBUTIONS.md)

## get it running

grab `quiera-linux-x86_64` from releases. you'll need an x11 or xwayland session, gtk 3, webkitgtk 4.1, and appindicator support for the tray.

```sh
chmod +x quiera-linux-x86_64
./quiera-linux-x86_64
```

## what the community edition adds

- **world clock** · pin cities and compare local times across time zones.
- **weather** · look up current conditions and a five-day forecast for your city from [open-meteo](https://open-meteo.com/).
- **downloads** · see your recent finished downloads and drag a file straight into another app.
- **notes** · write notes that save locally, search them, pin the good stuff, and undo deletes.
- **timers** · run several at once, pick a quick preset, or save your own.
- **songs v2** · follow word-synced lyrics and use **song sync** to save an offset for each track. line-only lyrics can use estimated word timings or stay line-synced.
- **system overview** · see your distro's installed logo and pick the cards you want, including cpu, gpu, memory, storage, temperatures, battery, and network speeds where available.
- **github widget** · see public activity, recent prs, and the contribution calendar. a heart appears when the widget can verify a contribution to the port.

open **settings**, then **tabs**, to reorder or hide the tabs you don't use. turn on **songs v2** from the **music** page, **system overview** from its own page, and the **github widget** from the **linux** page. the linux page also shows the maintainers and checks your desktop integrations. [maintainer roster](.github/MAINTAINERS.json)

## what else is in the island

- **music** · switch between mpris players, seek, and follow synced lyrics. this works with spotify and browsers that expose mpris.
- **calendar** · get meeting reminders from an ical link.
- **launcher and shelf** · find apps and files, do a quick calculation, or drop files into the island and send them to your phone over the local network.
- **desktop controls** · change volume and output devices with pulseaudio or pipewire. networkmanager and bluez handle wi-fi and bluetooth. mirror shows a local camera preview.
- **coding agents** · open settings and go to **ai agents** to connect claude code or codex, see active sessions, and check remaining quota. the port can also pick up an already-running codex session once connected. [agent integration details](docs/agents.md)

clipboard history stays in memory and skips entries marked private. notes, pinned cities, units, timers, presets, and song timing adjustments stay in your local profile.

lyrics can come from matching local `.lrc` and `.ttml` files, the player, [unison](https://unison.betterlyrics.org), [amll ttml db](https://github.com/amll-dev/amll-ttml-db), [better lyrics](https://docs.betterlyrics.org), lrclib, or optional netease. unison lyrics show a contributor credit. if you have a better lyrics key, set `QUIERA_BETTER_LYRICS_API_KEY` in the launch environment for cache misses.

## a closer look

![community tools showing system overview, weather, world clock, downloads, and notes](docs/images/community-tools.png)

![desktop tools showing timers, quick controls, github pull requests and contributions, and linux settings](docs/images/desktop-tools.png)

## build and run

use stable rust, node.js 22.12 or newer, and pnpm 10. [tauri's linux prerequisites](https://v2.tauri.app/start/prerequisites/)

**cachyos and arch**

```sh
sudo pacman -S --needed base-devel gtk3 webkit2gtk-4.1 libappindicator librsvg xdotool
```

**debian and ubuntu**

```sh
sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev
```

install the gstreamer good plugins for mirror and the pulseaudio client tools for audio controls. `pciutils` lets system overview show pci gpu names.

```sh
pnpm install --frozen-lockfile
pnpm tauri dev
```

build the standalone executable with `pnpm tauri build --no-bundle`. you'll find it at `src-tauri/target/release/quiera`. omit `--no-bundle` to build deb and rpm packages on a compatible build host.

## linux desktop notes

full click-through while collapsed and fullscreen tracking work with x11 windows. on wayland, the app runs through xwayland and the space outside the visible island stays click-through. desktop notification history, the windows share panel, and signed in-app updates are still missing on linux.

if your compositor takes a shortcut, bind the command in your desktop settings. use the full binary path if it isn't on your `PATH`.

```sh
./quiera-linux-x86_64 --launcher
./quiera-linux-x86_64 --toggle
./quiera-linux-x86_64 --settings
```

## credits

linux port maintained by [cgcristi](https://github.com/realcgcristi). original design and code by the [quiera contributors](https://github.com/quierapro/quiera-island). thanks to everyone helping out with the port. <3

[license](LICENSE) · [third-party notices](THIRD_PARTY_NOTICES.md)
