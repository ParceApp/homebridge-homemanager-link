<p align="center">
  <img alt="Homemanager Link" src="src/homebridge-ui/public/icon.png" width="127" />
</p>

<h1 align="center">Homemanager Link</h1>

<p align="center">
  Monitor your Homebridge server from anywhere with the <a href="https://homemanager-app.de">Homemanager App</a>.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-homemanager-link"><img alt="npm version" src="https://img.shields.io/npm/v/homebridge-homemanager-link"></a>
  <a href="https://github.com/ParceApp/homebridge-homemanager-link/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/ParceApp/homebridge-homemanager-link/actions/workflows/ci.yml/badge.svg"></a>
</p>

---

> [!IMPORTANT]
> Homemanager Link requires **Homemanager App 5.4.0** or later.

Homemanager Link connects your Homebridge server to Homemanager Cloud. The Homemanager App then shows how your server is doing, even when you are away from home, and lets you know when something needs your attention.

## Features

- **Server status anywhere:** see whether your server is online, plus CPU load, CPU temperature and memory usage with a short history.
- **Bridge monitoring:** follow the state of your main bridge and every child bridge, and see when one stops, restarts or crashes.
- **Plugin updates:** see which installed plugins have updates.
- **Push notifications and emails:** get notified automatically about available updates, bridge failures, or when CPU, memory or temperature go above your limits.

Homemanager Link monitors your server. It does not give remote access to your Homebridge UI or your accessories.

## Requirements

- **[Homebridge](https://homebridge.io)** 1.8 or later, or 2.x, with **Homebridge UI** installed. HOOBS is not supported.
- **[Homemanager App](https://apps.apple.com/app/id1440396849)** on iPhone or iPad, signed in with a Homemanager Cloud account.
- **Homemanager Link subscription.** This optional subscription is available in the Homemanager App through the App Store.

## Setup

1. **Install the plugin.**
   - Recommended: let the Homemanager App install Homemanager Link for you, **or**
   - Search for `homebridge-homemanager-link` in the Plugins tab of Homebridge UI, install it and restart Homebridge.
2. **Link your server.** Follow the setup wizard in the Homemanager App. Linking can only be started from the app.

There is nothing to configure by hand. The plugin stays idle until you link it.

## Plugin Settings

Open the plugin settings in Homebridge UI to see the link status:

| Status | Meaning |
|---|---|
| **Not Linked** | The plugin is running but not linked. Open the Homemanager App to link this server. |
| **Linking…** | The app is linking this server right now. |
| **Linked & Active** | Everything works. Your server reports to Homemanager Cloud. |
| **Suspended** | The server is still linked, but your Homemanager Link subscription has ended. Renew it in the Homemanager App. |
| **Relink Required** | The connection to Homemanager Cloud has expired. Open the Homemanager App to link the server again. |
| **Not Running** | The plugin is not running. Check that it is enabled and restart Homebridge or its child bridge. |

## Unlinking

You can unlink your server in any of these ways. Reporting stops right away.

- **Homebridge UI:** open the plugin settings and click **Unlink Server**.
- **Homemanager App:** unlink the server in the app.
- **Delete your Homemanager Cloud account:** this unlinks all of your servers.

To remove the plugin completely, unlink first, then uninstall it in the Plugins tab of Homebridge UI. You can also delete the `homemanager` folder in your Homebridge storage folder afterwards.

## Data & Privacy

Homemanager Link sends nothing until you link your server in the Homemanager App. Once linked, it sends the following to Homemanager Cloud:

- **System:** OS type, platform, Node.js version, CPU load, CPU temperature, memory usage, and system and process uptime (with a short history of each).
- **Bridges:** name, type, status, process ID and the plugin running on each main and child bridge, and when bridges stop, restart or crash.
- **Plugins:** installed plugin names and versions, and whether they are disabled or have updates.

No accessories or their states, logs, passwords or network details are sent.

To read this data, the plugin talks to Homebridge UI on the same machine. It signs its own access token with the secret key Homebridge UI keeps in your Homebridge storage folder (`.uix-secrets`). It uses that token only to read status information. It never changes your Homebridge configuration. Credentials for Homemanager Cloud are stored in the `homemanager` folder in your Homebridge storage folder.

See the [Homemanager privacy policy](https://homemanager-app.de/privacy) for how Homemanager Cloud handles this data.

## Help

- [Homemanager Docs](https://docs.homemanager-app.de/)
- [Homemanager Website](https://homemanager-app.de)
- Support: [support@homemanager-app.de](mailto:support@homemanager-app.de)
- [Report an issue](https://github.com/ParceApp/homebridge-homemanager-link/issues)

## Development

Install dependencies with `npm install`.

```bash
npm test            # Run all unit tests once (Vitest)
npm run test:watch  # Run tests in watch mode
npm run dev         # Build and start a local Homebridge with this plugin
```

### Linking a Homebridge instance from the command line

You can link a running Homebridge instance without the Homemanager App:

```bash
npm run link -- --username <user> --password <pass> --token <registrationToken>
```

Optional flags:
- `--url <url>`: Homebridge UI URL (default `http://localhost:8581`)
- `--otp <code>`: one-time code, if 2FA is enabled for the Homebridge UI account

### Custom API URL

To test against a local or staging backend, set `apiBaseUrl` under **Advanced Settings** in the plugin settings (or in `config.json`). The default is `https://api.homemanager-app.de`. The URL must use `https://`; plain `http://` is only allowed for localhost.
