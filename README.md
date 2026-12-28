# Household Manager

Household Manager is a self-hosted household app for Windows. One home PC serves a simple web app that everyone in the household can open on their phones. Inventory, shopping, chores, projects, and recipes are saved on that PC, so every device sees the same live data.

It is an installable mobile web app (PWA). There is no cloud account, and nothing is uploaded anywhere.

## Features

- **Pantry and expiration tracking.** Track items in Pantry, Freezer, Fridge, Spices, and Other. Mark items Have, Low, or Out, and give them an optional expiration date. Expired items and items due within 7 days show up under Expiring Soon.
- **Recipes with smart ingredient matching.** Save recipes and see which ingredients you already have. Plain water (including hot, cold, or ice water) is not treated as an ingredient the checker looks for.
- **Keep-screen-awake cooking mode.** While a recipe is open, turn on **Keep screen awake** so the phone does not dim while you cook.
- **Automatic cup conversion for flour, sugar, and rice.** If you enter these dry staples by weight, they are stored in cups: flour about 3.75 cups per lb, granulated or brown sugar about 2.25 cups per lb, powdered sugar about 3.75 cups per lb, and dry rice about 2.35 cups per lb.
- **Shopping list.** Keep a shared shopping list, and add pantry items that are low or out.
- **Chores, points, and projects.** Assign chores, spin the chore wheel, track points, XP, levels, and streaks, and plan household projects.
- **Per-device household profiles.** Each phone can remember who is using it. Household members start empty on a fresh install; add or remove people in Settings.
- **Installable mobile PWA.** Add the app to your home screen and use it like a regular app. If the PC is unreachable, the phone shows the last list it loaded.

## Windows quick start

You need Windows 10 or 11. The server uses the built-in Windows PowerShell 5.1. No extra runtime is required.

1. Download the release zip and unzip it, for example to `C:\HouseholdManager`. Pick a folder you will not move later, because the Windows startup shortcut points at this folder.
2. Double-click `Setup.bat`.
   - It creates the `Data` and `Backups` folders.
   - It adds a **Household Manager Server** shortcut to your Windows Startup folder, so the server starts hidden when you sign in, with an icon in the system tray.
   - It starts the server now on local port **8788**.
   - It adds a **Household Manager Backups** shortcut on the desktop.
   - If Tailscale is installed, it also turns on the optional phone link described below.
3. On the PC, open [http://127.0.0.1:8788/](http://127.0.0.1:8788/).
4. On a phone on the same Tailscale network, open the https link Setup prints, then use **Add to Home Screen**.

A fresh install starts with an empty inventory, no recipes, and no household members. Add people under Settings → Household members.

### Everyday controls

| File | What it does |
| --- | --- |
| `Setup.bat` | One-time setup. Safe to run again. |
| `Start Server.bat` | Starts the server hidden, with the system tray icon. |
| `Stop Server.bat` | Stops the server and removes the tray icon. |
| `Launch-Hidden.vbs` | Starts the tray icon with no console window. |
| `Uninstall-Startup.bat` | Removes the startup shortcut, stops the server, and turns off the Tailscale link on port 8443. Your data is kept. |

The tray icon menu can open the app locally or through Tailscale, open the app folder, restart the server, or stop it.

## Optional Tailscale remote access

The server listens only on the PC itself (`127.0.0.1:8788`). To open it from phones, use [Tailscale](https://tailscale.com/download):

1. Install Tailscale on the PC and on each phone, and sign in to the same tailnet.
2. Run `Setup.bat`. It runs:

   ```text
   tailscale serve --bg --https=8443 8788
   ```

3. If Tailscale asks you to enable HTTPS, open the link it prints, enable HTTPS, and run `Setup.bat` again.
4. Setup prints your link, in the form `https://<this-pc-name>.<your-tailnet>.ts.net:8443/`, and copies it to the clipboard.

Port 8443 is used so this link does not take over the default HTTPS port 443.

## Local data and backups

Everything stays on the PC:

| Path | Contents |
| --- | --- |
| `Data\pantry.json` | The live household data |
| `Backups\pantry-latest.json` | The newest backup copy |
| `Backups\pantry-YYYY-MM-DD.json` | One backup per day |

To restore a backup, stop the server, copy a file from `Backups` over `Data\pantry.json`, and start the server again.

`Data\`, `Backups\`, logs, and PID files are ignored by git so household data is not committed.

## Updating

Replace the program files and the `app` folder. Leave `Data` and `Backups` in place. Then restart the server with the tray menu, or with `Stop Server.bat` and `Start Server.bat`.

## License

MIT License. See [LICENSE](LICENSE).

Copyright (c) 2026 Household Manager Contributors
