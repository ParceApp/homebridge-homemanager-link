const DEFAULT_API_BASE_URL = 'https://api.homemanager-app.de/v1';

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]));
}

const muted = (text) => '<span class="text-muted">' + text + '</span>';
const serverIdCode = (status) => '<code>' + esc(status.serverId || 'N/A') + '</code>';

const STATES = {
  NOT_RUNNING: {
    color: 'danger',
    alert: '<strong>Plugin Not Running:</strong> The Homemanager plugin platform is not running. '
      + 'Please verify your configuration and restart Homebridge (or its child bridge).',
    badge: 'Not Running',
    serverId: () => muted('N/A'),
    dates: false,
    unlink: false,
  },
  ACTIVE: {
    color: 'success',
    alert: '<strong>Linked &amp; Active:</strong> This Homebridge instance is successfully connected to Homemanager Cloud. '
      + 'You can monitor this server in the <strong>Homemanager app</strong>, even when you are away from home.',
    badge: 'Linked & Active',
    serverId: serverIdCode,
    dates: true,
    unlink: true,
  },
  SUSPENDED: {
    color: 'warning',
    alert: '<strong>Subscription Inactive:</strong> This server is still linked, but your Homemanager Link subscription has ended. '
      + 'Renew it in the <strong>Homemanager app</strong>.',
    badge: 'Suspended',
    serverId: serverIdCode,
    dates: true,
    unlink: true,
  },
  RELINK_REQUIRED: {
    color: 'warning',
    alert: '<strong>Relink Required:</strong> The connection to Homemanager Cloud has expired. '
      + 'Open the <strong>Homemanager app</strong> to link this server again.',
    badge: 'Relink Required',
    serverId: serverIdCode,
    dates: false,
    unlink: true,
  },
  PAIRING: {
    color: 'info',
    alert: '<strong>Linking in Progress:</strong> Linking this server with Homemanager Cloud…',
    badge: 'Linking…',
    serverId: () => muted('Linking…'),
    dates: false,
    unlink: false,
  },
  // any other state (e.g. UNLINKED)
  DEFAULT: {
    color: 'secondary',
    alert: '<strong>Not Linked:</strong> Open the <strong>Homemanager app</strong> to link this Homebridge server to your account.',
    badge: 'Not Linked',
    serverId: () => muted('Not linked yet'),
    dates: false,
    unlink: false,
  },
};

(async () => {

  try {
    const currentConfig = await homebridge.getPluginConfig();

    const pageIntro = document.getElementById('pageIntro');
    const pageStatus = document.getElementById('pageStatus');
    const disabledBanner = document.getElementById('disabledBanner');
    const disabledEnable = document.getElementById('disabledEnable');
    const introLink = document.getElementById('introLink');

    const statusAlert = document.getElementById('statusAlert');
    const statusStateBadge = document.getElementById('statusStateBadge');
    const statusServerId = document.getElementById('statusServerId');
    const statusApiBaseUrl = document.getElementById('statusApiBaseUrl');
    const rowLinkedSince = document.getElementById('rowLinkedSince');
    const statusLinkedAt = document.getElementById('statusLinkedAt');
    const rowTokenExpiry = document.getElementById('rowTokenExpiry');
    const statusTokenExpiry = document.getElementById('statusTokenExpiry');
    const btnUnlink = document.getElementById('btnUnlink');
    const unlinkConfirmCard = document.getElementById('unlinkConfirmCard');
    const unlinkCancel = document.getElementById('unlinkCancel');
    const unlinkConfirm = document.getElementById('unlinkConfirm');
    let prevState;

    /** Show a date row when `value` is set, hide it otherwise. */
    function setDateRow(row, cell, value) {
      row.style.display = value ? '' : 'none';
      if (value) {
        cell.textContent = new Date(value).toLocaleString();
      }
    }

    function updateUI(status) {
      if (prevState !== status?.state) {
        btnUnlink.style.display = 'none';
        unlinkConfirmCard.style.display = 'none';
      }
      prevState = status?.state;

      const view = !status || !status.pluginRunning
        ? STATES.NOT_RUNNING
        : STATES[status.state] || STATES.DEFAULT;

      statusAlert.className = 'alert mx-1 alert-' + view.color;
      statusAlert.innerHTML = view.alert;
      statusStateBadge.className = 'badge badge-' + view.color;
      statusStateBadge.textContent = view.badge;
      statusServerId.innerHTML = view.serverId(status || {});
      statusApiBaseUrl.innerHTML = '<code>' + esc(status?.apiBaseUrl || DEFAULT_API_BASE_URL) + '</code>';

      setDateRow(rowLinkedSince, statusLinkedAt, view.dates && status.linkedAt);
      setDateRow(rowTokenExpiry, statusTokenExpiry, view.dates && status.tokenExpiry);

      btnUnlink.style.display = view.unlink && unlinkConfirmCard.style.display !== 'block'
        ? 'inline-block'
        : 'none';
    }

    async function fetchStatus() {
      try {
        updateUI(await homebridge.request('/status'));
      } catch (err) {
        console.error('Failed to load status:', err);
        updateUI({
          pluginRunning: false,
          error: err.message || String(err),
        });
      }
    }

    /** Status first; the schema form (advanced settings) is rendered by Homebridge below it. */
    const showMain = () => {
      pageIntro.style.display = 'none';
      pageStatus.style.display = 'block';
      homebridge.showSchemaForm();
    };

    const showIntro = () => {
      introLink.addEventListener('click', showMain);
      homebridge.hideSchemaForm();
      pageIntro.style.display = 'block';
    };

    const showDisabledBanner = () => {
      disabledBanner.style.display = 'block';
    };

    const enablePlugin = async () => {
      homebridge.showSpinner();
      disabledBanner.style.display = 'none';
      if (currentConfig.length > 0) {
        currentConfig[0].disablePlugin = false;
        await homebridge.updatePluginConfig(currentConfig);
        await homebridge.savePluginConfig();
      }
      homebridge.hideSpinner();
    };

    disabledEnable.addEventListener('click', () => enablePlugin());

    btnUnlink.addEventListener('click', () => {
      unlinkConfirmCard.style.display = 'block';
      btnUnlink.style.display = 'none';
    });

    unlinkCancel.addEventListener('click', () => {
      unlinkConfirmCard.style.display = 'none';
      btnUnlink.style.display = 'inline-block';
    });

    unlinkConfirm.addEventListener('click', async () => {
      unlinkConfirmCard.style.display = 'none';
      try {
        homebridge.showSpinner();
        updateUI(await homebridge.request('/unlink'));
        homebridge.toast.success('Server unlinked successfully', 'Homemanager Link');
      } catch (err) {
        homebridge.toast.error(err.message || String(err), 'Unlink Failed');
      } finally {
        homebridge.hideSpinner();
      }
    });

    if (currentConfig.length) {
      showMain();
      if (currentConfig[0].disablePlugin) {
        showDisabledBanner();
      }
    } else {
      currentConfig.push({ name: 'Homemanager' });
      await homebridge.updatePluginConfig(currentConfig);
      showIntro();
    }

    await fetchStatus();
    setInterval(() => {
      fetchStatus();
    }, 2000);
  } catch (err) {
    homebridge.toast.error(err.message, 'Error');
  } finally {
    homebridge.hideSpinner();
  }
})();
