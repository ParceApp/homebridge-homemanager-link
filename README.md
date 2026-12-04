<p align="center">
    <img alt="Homemanager Link" src="assets/icon.png" width="127" />
</p>

<span align="center" >

# Homemanager Link

Homemanager Link lets you monitor your Homebridge server remotely via the [Homemanager App](https://homemanager-app.de).

---
</span>

## Prerequisites

To use this plugin, you will need to already have installed:
  - **[Node](https://nodejs.org)**: latest version of `v22`, `v24` or `v26`
  - **[Homebridge](https://homebridge.io)**: `>=v1.8.0` or above with Homebridge UI installed. Note that HOOBS is currently not supported.
  - **[Homemanager App](https://homemanager-app.de)**: required to link and configure your Homebridge server.

## Setup

1. **Install the plugin**:
   - (Recommended) Use the [Homemanager App](https://homemanager-app.de) to install Homemanager Link automatically, **or**
   - Install Homemanager Link (`homebridge-homemanager-link`) from Home the Plugins tab in Homebridge UI and restart Homebridge.
2. **Linking your server**:
   - Follow the setup wizard inside the Homemanager App to link your Homebridge server. Please note that setting up Homemanager Link  can only be done there.

## Configuration

Configuration is handled automatically during setup. If you need to point the plugin to a custom or local backend, open **Advanced Settings** in the plugin settings UI (or edit `config.json`):

| Option | Default | Description |
|---|---|---|
| `apiBaseUrl` | `https://api.homemanager-app.de/v1` | Base URL of the Homemanager Cloud API. Must use `https://` (plain `http://` is permitted only for localhost). |

## Development

Install dependencies first with `npm install`.

### Running Tests

```bash
npm test            # Run all unit tests once (Vitest)
npm run test:watch  # Run tests in watch mode
```

### Manually Linking a Homebridge Instance

During development, you can link a running Homebridge instance directly from the CLI without using the Homemanager app:

```bash
npm run link -- --username <user> --password <pass> --token <registrationToken>
```

Optional flags:
- `--url <url>` — Homebridge UI URL (defaults to `http://localhost:8581`)
- `--otp <code>` — One-time passcode if 2FA is enabled on the Homebridge UI account

## Help/About

- [Homemanager Website](https://homemanager-app.de)
- [Homemanager Docs](https://docs.homemanager-app.de/)
- [Report an Issue](https://github.com/ParceApp/homebridge-homemanager-link/issues)
