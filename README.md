<p align="center">
    <img alt="Homemanager Link Icon" src="assets/icon.png" width="146" />
</p>

<span align="center" >

# Homemanager Link

---

</span>

Homebridge plugin that links your Homebridge server to [Homemanager Cloud](https://homemanager-app.de), so you can manage it from the Homemanager app on iPhone and iPad.


## Install

Install **Homemanager Link** (`homebridge-homemanager-link`) from the Plugins tab of Homebridge Config UI X, then restart Homebridge.

## Link this server

1. Open the **Homemanager app** on your iPhone or iPad.
2. Tap **Add Server** and follow the instructions.

The plugin settings page (Plugins → Homemanager Link → Settings → Status) shows whether the server is linked, its server id and when the cloud token expires.

If the status says **Relink Required**, the cloud session expired or was revoked. Re-authorize the server from the app, or press **Unlink Server** and link again.

## Unlink

Press **Unlink Server** on the status page. The plugin revokes its cloud token and removes the local credentials.

## Configuration

| Option       | Default                             | Description                                                                                  |
|--------------|-------------------------------------|----------------------------------------------------------------------------------------------|
| `apiBaseUrl` | `https://api.homemanager-app.de/v1` | Cloud API URL. Must use https; plain http is only accepted for localhost during development. |

## Development

```shell
npm install
npm test
npm run watch   # build and run Homebridge from ./test/hbConfig, restarting on changes
```

`npm run pair -- --username <user> --password <pass> --token <registrationToken>` links a running dev instance without the app.
