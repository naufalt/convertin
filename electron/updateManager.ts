import { app, ipcMain, shell, Notification } from 'electron';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export interface UpdateInfo {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseName: string;
  releaseNotes: string;
  downloadUrl?: string;
  fileName?: string;
  publishedAt?: string;
}

const GITHUB_REPO = 'naufalt/convertin';

function fetchLatestRelease(): Promise<any> {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.github.com',
      path: `/repos/${GITHUB_REPO}/releases/latest`,
      headers: {
        'User-Agent': 'Convertin-App',
        Accept: 'application/vnd.github.v3+json'
      }
    };

    https
      .get(options, (res) => {
        let rawData = '';
        res.on('data', (chunk) => {
          rawData += chunk;
        });
        res.on('end', () => {
          try {
            if (res.statusCode === 200) {
              resolve(JSON.parse(rawData));
            } else if (res.statusCode === 404) {
              resolve(null);
            } else {
              reject(new Error(`GitHub API returned status ${res.statusCode}: ${rawData}`));
            }
          } catch (e) {
            reject(e);
          }
        });
      })
      .on('error', (err) => reject(err));
  });
}

function compareVersions(v1: string, v2: string): number {
  // returns 1 if v1 > v2, -1 if v1 < v2, 0 if equal
  const clean = (v: string) => v.replace(/^v/i, '').trim();
  const p1 = clean(v1).split('.').map(Number);
  const p2 = clean(v2).split('.').map(Number);
  const len = Math.max(p1.length, p2.length);

  for (let i = 0; i < len; i++) {
    const num1 = p1[i] || 0;
    const num2 = p2[i] || 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  return 0;
}

let downloadedInstallerPath: string | null = null;

export function setupUpdateManager(mainWindow: Electron.BrowserWindow | null) {
  const STORE_URL = 'ms-windows-store://pdp/?productid=9NTDCTBZVQ3Z';
  let notifiedVersion: string | null = null;

  const checkAndNotifyStoreUpdate = async () => {
    try {
      const currentVersion = app.getVersion();
      const release = await fetchLatestRelease();
      if (!release) return;

      const latestTag = release.tag_name || release.name || '';
      const latestVer = latestTag.replace(/^v/i, '');
      if (compareVersions(latestTag, currentVersion) > 0 && notifiedVersion !== latestVer) {
        notifiedVersion = latestVer;
        if (Notification.isSupported()) {
          const notif = new Notification({
            title: `Update Tersedia — ConvertIn v${latestVer}`,
            body: 'Versi terbaru sudah tersedia di Microsoft Store. Klik untuk memperbarui.',
          });
          notif.on('click', () => {
            shell.openExternal(STORE_URL);
          });
          notif.show();
        }
      }
    } catch {
      // Ignore background update check errors
    }
  };

  // Check 10s after startup, then every 4 hours while app is open
  setTimeout(checkAndNotifyStoreUpdate, 10_000);
  setInterval(checkAndNotifyStoreUpdate, 4 * 60 * 60 * 1000);

  // Check for updates against GitHub Releases metadata, then refer user to Microsoft Store
  ipcMain.handle('updater:check', async (): Promise<UpdateInfo> => {
    const currentVersion = app.getVersion();
    try {
      const release = await fetchLatestRelease();
      if (!release) {
        return {
          hasUpdate: false,
          currentVersion,
          latestVersion: currentVersion,
          releaseName: 'Microsoft Store',
          releaseNotes: 'Pembaruan ConvertIn dikelola melalui Microsoft Store.'
        };
      }

      const latestTag = release.tag_name || release.name || '';
      const hasUpdate = compareVersions(latestTag, currentVersion) > 0;

      return {
        hasUpdate,
        currentVersion,
        latestVersion: latestTag.replace(/^v/i, ''),
        releaseName: release.name || latestTag,
        releaseNotes: release.body || 'Pembaruan tersedia di Microsoft Store.',
        downloadUrl: 'ms-windows-store://pdp/?productid=9NTDCTBZVQ3Z',
        publishedAt: release.published_at
      };
    } catch (err: any) {
      console.error('[Updater] Failed to check for update:', err);
      return {
        hasUpdate: false,
        currentVersion,
        latestVersion: currentVersion,
        releaseName: 'Microsoft Store',
        releaseNotes: 'Pembaruan ConvertIn dikelola melalui Microsoft Store.'
      };
    }
  });

  // Download update
  ipcMain.handle('updater:download', async (_event, downloadUrl: string): Promise<{ success: boolean; error?: string }> => {
    if (!downloadUrl) {
      return { success: false, error: 'No download URL specified' };
    }

    try {
      const tempDir = app.getPath('temp');
      const targetPath = path.join(tempDir, 'Convertin-Update-Setup.exe');

      await new Promise<void>((resolve, reject) => {
        const requestWithRedirect = (url: string) => {
          https.get(url, { headers: { 'User-Agent': 'Convertin-App' } }, (res) => {
            // Handle redirects (GitHub uses 302 redirects for release asset downloads)
            if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
              requestWithRedirect(res.headers.location);
              return;
            }

            if (res.statusCode !== 200) {
              reject(new Error(`Failed to download update, status code: ${res.statusCode}`));
              return;
            }

            const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
            let receivedBytes = 0;
            const fileStream = fs.createWriteStream(targetPath);

            res.on('data', (chunk) => {
              receivedBytes += chunk.length;
              if (totalBytes > 0 && mainWindow && !mainWindow.isDestroyed()) {
                const percent = Math.round((receivedBytes / totalBytes) * 100);
                mainWindow.webContents.send('updater:download-progress', {
                  percent,
                  receivedBytes,
                  totalBytes
                });
              }
            });

            res.pipe(fileStream);

            fileStream.on('finish', () => {
              fileStream.close();
              downloadedInstallerPath = targetPath;
              resolve();
            });

            fileStream.on('error', (err) => {
              fs.unlink(targetPath, () => {});
              reject(err);
            });
          }).on('error', (err) => reject(err));
        };

        requestWithRedirect(downloadUrl);
      });

      return { success: true };
    } catch (err: any) {
      console.error('[Updater] Download error:', err);
      return { success: false, error: err.message };
    }
  });

  // Install downloaded update and restart
  ipcMain.handle('updater:install', async () => {
    if (!downloadedInstallerPath || !fs.existsSync(downloadedInstallerPath)) {
      return { success: false, error: 'Installer file not found' };
    }

    try {
      // In Inno Setup, /SP- disables the "This will install... Do you wish to continue?" prompt
      // /SUPPRESSMSGBOXES prevents dialogs from popping up
      // /SILENT runs the wizard without asking pages
      // Launch installer detached so it proceeds after app exits
      const child = spawn(
        downloadedInstallerPath,
        ['/SILENT', '/SP-', '/SUPPRESSMSGBOXES', '/CLOSEAPPLICATIONS', '/RESTARTAPPLICATIONS'],
        {
          detached: true,
          stdio: 'ignore'
        }
      );
      child.unref();

      // Exit current application immediately so the installer can overwrite locked files
      setTimeout(() => {
        app.exit(0);
      }, 300);

      return { success: true };
    } catch (err: any) {
      console.error('[Updater] Install error:', err);
      return { success: false, error: err.message };
    }
  });

  // Open release page in browser
  ipcMain.handle('updater:open-release-page', async () => {
    await shell.openExternal(`https://github.com/${GITHUB_REPO}/releases`);
  });
}

