# Changelog

All notable changes to this project are documented in this file. This project follows [Semantic Versioning](https://semver.org).

## 1.0.0
- Public release: Homemanager Link is now available in Homemanager App 5.4.0 or later. It connects your Homebridge server to Homemanager Cloud and lets you monitor it remotely.

## 0.3.0-beta.0
- Add a `/refresh-subscription` request to the plugin UI server that checks right away whether a suspended subscription was renewed.
- Fix an issue where the plugin did not notice a suspended subscription while running, kept reporting and logged a warning every 2 minutes.

## 0.2.0-beta.1
- Fix an issue where the plugin published the memory usage in bytes instead of MiB

## 0.2.0-beta.0

- Fix an issue where the link service did not reload the platform config before starting the claiming process, which lead to claiming failures.
- Use a WebSocket connection to receive status updates in the plugin UI instead of polling the status.

## 0.1.0-beta.0

- First public beta: link your Homebridge server to the Homemanager App and monitor it remotely.
