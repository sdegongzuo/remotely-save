// biome-ignore lint/suspicious/noShadowRestrictedNames: <explanation>
import AggregateError from "aggregate-error";
import cloneDeep from "lodash/cloneDeep";
import debounce from "lodash/debounce";
import {
  type EventRef,
  Events,
  FileSystemAdapter,
  MarkdownView,
  type Modal,
  Notice,
  Platform,
  Plugin,
  type Setting,
  type TAbstractFile,
  TFile,
  TFolder,
  addIcon,
  requireApiVersion,
  setIcon,
} from "obsidian";
import {
  COMMAND_CALLBACK_BOX,
  COMMAND_CALLBACK_KOOFR,
  COMMAND_CALLBACK_ONEDRIVEFULL,
  COMMAND_CALLBACK_PCLOUD,
  COMMAND_CALLBACK_PRO,
  COMMAND_CALLBACK_YANDEXDISK,
} from "../pro/src/baseTypesPro";
import type {
  RemotelySavePluginSettings,
  SyncTriggerSourceType,
} from "./baseTypes";
import {
  COMMAND_CALLBACK,
  COMMAND_CALLBACK_DROPBOX,
  COMMAND_CALLBACK_ONEDRIVE,
  COMMAND_URI,
} from "./baseTypes";
import { API_VER_ENSURE_REQURL_OK } from "./baseTypesObs";
import { messyConfigToNormal, normalConfigToMessy } from "./configPersist";
import {
  DEFAULT_AZUREBLOBSTORAGE_CONFIG,
  DEFAULT_BOX_CONFIG,
  DEFAULT_DROPBOX_CONFIG,
  DEFAULT_GOOGLEDRIVE_CONFIG,
  DEFAULT_KOOFR_CONFIG,
  DEFAULT_ONEDRIVEFULL_CONFIG,
  DEFAULT_ONEDRIVE_CONFIG,
  DEFAULT_PCLOUD_CONFIG,
  DEFAULT_PROFILER_CONFIG,
  DEFAULT_PRO_CONFIG,
  DEFAULT_S3_CONFIG,
  DEFAULT_WEBDAV_CONFIG,
  DEFAULT_WEBDIS_CONFIG,
  DEFAULT_YANDEXDISK_CONFIG,
} from "./defaultConfigs";
import {
  DirtyTracker,
  SyncEchoFilter,
  toCanonicalVaultPath,
} from "./dirtyTracker";
import { getClient } from "./fsGetter";
import { I18n } from "./i18n";
import type { LangTypeAndAuto, TransItemType } from "./i18n";
import { LifecycleScheduler } from "./lifecycleScheduler";
import {
  type InternalDBs,
  clearAllLoggerOutputRecords,
  clearExpiredSyncPlanRecords,
  getLastFailedSyncTimeByVault,
  getLastSuccessSyncTimeByVault,
  prepareDBs,
  upsertLastFailedSyncTimeByVault,
  upsertLastSuccessSyncTimeByVault,
} from "./localdb";
import { RS_META_FOLDER, changeMobileStatusBar, mkdirpInVault } from "./misc";
import type { Profiler } from "./profiler";
import { RemotelySaveSettingTab } from "./settingsTab";

declare const __REMOTELY_SAVE_S3_ONLY__: boolean | undefined;

const DEFAULT_SETTINGS: RemotelySavePluginSettings = {
  s3: DEFAULT_S3_CONFIG,
  webdav: DEFAULT_WEBDAV_CONFIG,
  dropbox: DEFAULT_DROPBOX_CONFIG,
  onedrive: DEFAULT_ONEDRIVE_CONFIG,
  onedrivefull: DEFAULT_ONEDRIVEFULL_CONFIG,
  webdis: DEFAULT_WEBDIS_CONFIG,
  googledrive: DEFAULT_GOOGLEDRIVE_CONFIG,
  box: DEFAULT_BOX_CONFIG,
  pcloud: DEFAULT_PCLOUD_CONFIG,
  yandexdisk: DEFAULT_YANDEXDISK_CONFIG,
  koofr: DEFAULT_KOOFR_CONFIG,
  azureblobstorage: DEFAULT_AZUREBLOBSTORAGE_CONFIG,
  password: "",
  serviceType: "s3",
  currLogLevel: "info",
  // vaultRandomID: "", // deprecated
  autoRunEveryMilliseconds: -1,
  initRunAfterMilliseconds: -1,
  syncOnSaveAfterMilliseconds: -1,
  agreeToUploadExtraMetadata: true, // as of 20240106, it's safe to assume every new user agrees with this
  concurrency: 5,
  syncConfigDir: false,
  syncBookmarks: false,
  syncUnderscoreItems: false,
  lang: "auto",
  logToDB: false,
  skipSizeLargerThan: -1,
  ignorePaths: [],
  onlyAllowPaths: [],
  enableStatusBarInfo: true,
  deleteToWhere: "system",
  agreeToUseSyncV3: false,
  conflictAction: "keep_newer",
  howToCleanEmptyFolder: "clean_both",
  protectModifyPercentage: 50,
  syncDirection: "bidirectional",
  obfuscateSettingFile: true,
  enableMobileStatusBar: false,
  encryptionMethod: "unknown",
  profiler: DEFAULT_PROFILER_CONFIG,
  pro: DEFAULT_PRO_CONFIG,
};

interface OAuth2Info {
  verifier?: string;
  helperModal?: Modal;
  authDiv?: HTMLElement;
  revokeDiv?: HTMLElement;
  revokeAuthSetting?: Setting;
}

const iconNameSyncWait = `remotely-save-sync-wait`;
const iconNameSyncRunning = `remotely-save-sync-running`;
const iconNameLogs = `remotely-save-logs`;

const ICON_SVG_SYNC_WAIT = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>`;
const ICON_SVG_SYNC_RUNNING = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`;
const ICON_SVG_LOGS = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>`;

const getIconSvg = () => ({
  iconSvgSyncWait: ICON_SVG_SYNC_WAIT,
  iconSvgSyncRunning: ICON_SVG_SYNC_RUNNING,
  iconSvgLogs: ICON_SVG_LOGS,
});

const getStatusBarShortMsgFromSyncSource = (
  t: (x: TransItemType, vars?: any) => string,
  s: SyncTriggerSourceType | undefined
) => {
  if (s === undefined) {
    return "";
  }
  switch (s) {
    case "manual":
      return t("statusbar_sync_source_manual");
    case "dry":
      return t("statusbar_sync_source_dry");
    case "auto":
      return t("statusbar_sync_source_auto");
    case "auto_once_init":
      return t("statusbar_sync_source_auto_once_init");
    case "auto_sync_on_save":
      return t("statusbar_sync_source_auto_sync_on_save");
    default:
      throw Error(`no translate for ${s}`);
  }
};

export default class RemotelySavePlugin extends Plugin {
  settings!: RemotelySavePluginSettings;
  db!: InternalDBs;
  isSyncing!: boolean;
  hasPendingSyncOnSave!: boolean;
  statusBarElement!: HTMLSpanElement;
  oauth2Info!: OAuth2Info;
  currLogLevel!: string;
  currSyncMsg?: string;
  syncRibbon?: HTMLElement;
  autoRunIntervalID?: number;
  initRunTimeoutID?: number;
  syncOnSaveIntervalID?: number;
  debouncedSyncOnSave?: ReturnType<typeof debounce>;
  syncOnSaveVaultEventRefs: EventRef[] = [];
  syncOnSaveDoneEventRef?: EventRef;
  dirtyTracker = new DirtyTracker();
  echoFilter = new SyncEchoFilter();
  lifecycleScheduler?: LifecycleScheduler;
  private seamlessVaultRefs: EventRef[] = [];
  private seamlessWorkspaceRefs: EventRef[] = [];
  private seamlessSyncEventRefs: EventRef[] = [];
  private seamlessDomCleanupFns: (() => void)[] = [];
  private lastKeystrokeAtMs = 0;
  private safeWriter?: {
    recordKeystroke: (atMs?: number) => void;
    applyRemoteFile: (
      path: string,
      content: ArrayBuffer,
      mtime: number | undefined,
      deviceId: string,
      bridge: any,
      options?: { isLocalModified?: boolean }
    ) => Promise<any>;
    dispose: () => void;
  };
  private lastConflictHint?: string;
  i18n!: I18n;
  vaultRandomID!: string;
  private dbReadyPromise?: Promise<void>;
  private isUnloaded = false;
  debugServerTemp?: string;
  syncEvent?: Events;
  appContainerObserver?: MutationObserver;

  async ensureDBReady(): Promise<void> {
    if (
      this.db !== undefined &&
      this.vaultRandomID !== undefined &&
      this.vaultRandomID !== ""
    ) {
      return;
    }
    if (this.dbReadyPromise === undefined) {
      const p = (async () => {
        const profileID = this.getCurrProfileID();
        const vaultRandomIDFromOldConfigFile =
          await this.getVaultRandomIDFromOldConfigFile();
        const vaultBasePath = this.getVaultBasePath();
        await this.prepareDBAndVaultRandomID(
          vaultBasePath,
          vaultRandomIDFromOldConfigFile,
          profileID
        );
        await this.dirtyTracker.ensureLoaded(
          this.db,
          this.vaultRandomID,
          profileID
        );
      })().catch((err) => {
        this.dbReadyPromise = undefined;
        throw err;
      });
      this.dbReadyPromise = p;
    }
    await this.dbReadyPromise;
  }

  async ensureDirtyTrackerReady(
    profileID = this.getCurrProfileID()
  ): Promise<void> {
    await this.ensureDBReady();
    if (this.isUnloaded) {
      return;
    }
    await this.dirtyTracker.ensureLoaded(
      this.db,
      this.vaultRandomID,
      profileID
    );
  }

  private async _initDeferredStartup(): Promise<void> {
    if (this.isUnloaded) {
      return;
    }
    // Check OAuth expiry without blocking onload
    await this.checkIfOauthExpires();
    if (this.isUnloaded) {
      return;
    }
    this.tryToAddIgnoreFile();
    try {
      await this.ensureDBReady();
    } catch (err: any) {
      console.error("Failed to initialize internal DB:", err);
      new Notice(
        err?.message ?? "error of prepareDBAndVaultRandomID",
        10 * 1000
      );
      return;
    }
    if (this.isUnloaded) {
      return;
    }
    if (this.statusBarElement !== undefined && !this.isSyncing) {
      this.updateLastSyncMsg(
        undefined,
        "not_syncing",
        await getLastSuccessSyncTimeByVault(this.db, this.vaultRandomID),
        await getLastFailedSyncTimeByVault(this.db, this.vaultRandomID)
      );
    }
    this.enableAutoClearOutputToDBHistIfSet();
    this.enableAutoClearSyncPlanHist();
  }

  async syncRun(
    triggerSource: SyncTriggerSourceType = "manual",
    options?: { forceFullReconcile?: boolean }
  ) {
    const t = (x: TransItemType, vars?: any) => {
      return this.i18n.t(x, vars);
    };

    const getNotice = (
      s: SyncTriggerSourceType,
      msg: string,
      timeout?: number
    ) => {
      if (s === "manual" || s === "dry") {
        new Notice(msg, timeout);
      }
    };

    if (this.isSyncing) {
      getNotice(
        triggerSource,
        t("syncrun_alreadyrunning", {
          pluginName: this.manifest.name,
          syncStatus: "running",
          newTriggerSource: triggerSource,
        })
      );

      if (this.currSyncMsg !== undefined && this.currSyncMsg !== "") {
        getNotice(triggerSource, this.currSyncMsg);
      }
      return;
    }

    // Acquire sync lock immediately before any async work (e.g. ensureDBReady)
    // so concurrent triggers cannot race into syncer().
    this.isSyncing = true;
    let profiler: Profiler | undefined = undefined;
    let fsEncrypt: { closeResources: () => void } | undefined = undefined;

    try {
      await this.ensureDBReady();

      if (this.settings.profiler?.enable ?? false) {
        const { Profiler: ProfilerCtor } =
          require("./profiler") as typeof import("./profiler");
        profiler = new ProfilerCtor(
          undefined,
          this.settings.profiler?.enablePrinting ?? false,
          this.settings.profiler?.recordSize ?? false
        );
      }
      const { FakeFsLocal } =
        require("./fsLocal") as typeof import("./fsLocal");
      const { FakeFsEncrypt } =
        require("./fsEncrypt") as typeof import("./fsEncrypt");
      const { syncer } =
        require("../pro/src/sync") as typeof import("../pro/src/sync");
      const fsLocal = new FakeFsLocal(
        this.app.vault,
        this.settings.syncConfigDir ?? false,
        this.settings.syncBookmarks ?? false,
        this.app.vault.configDir,
        this.manifest.id,
        profiler,
        this.settings.deleteToWhere ?? "system"
      );
      const fsRemote = getClient(
        this.settings,
        this.app.vault.getName(),
        async () => await this.saveSettings()
      );
      const useWarmCipher =
        this.settings.serviceType === "s3" &&
        this.settings.s3.syncEngineMode === "turbo";
      const fsEncryptInstance = new FakeFsEncrypt(
        fsRemote,
        this.settings.password ?? "",
        this.settings.encryptionMethod ?? "rclone-base64",
        { useWarmCipherCache: useWarmCipher }
      );
      fsEncrypt = fsEncryptInstance;

      const profileID = this.getCurrProfileID();
      await this.ensureDirtyTrackerReady(profileID);

      const getProtectError = (
        protectModifyPercentage: number,
        realModifyDeleteCount: number,
        allFilesCount: number
      ) => {
        const percent = ((100 * realModifyDeleteCount) / allFilesCount).toFixed(
          1
        );
        const res = t("syncrun_abort_protectmodifypercentage", {
          protectModifyPercentage,
          realModifyDeleteCount,
          allFilesCount,
          percent,
        });
        return res;
      };

      const notifyFunc = async (s: SyncTriggerSourceType, step: number) => {
        switch (step) {
          case 0:
            if (s === "dry") {
              if (this.settings.currLogLevel === "info") {
                getNotice(s, t("syncrun_shortstep0"));
              } else {
                getNotice(s, t("syncrun_step0"));
              }
            }

            break;

          case 1:
            if (this.settings.currLogLevel === "info") {
              getNotice(
                s,
                t("syncrun_shortstep1", {
                  serviceType: this.settings.serviceType,
                })
              );
            } else {
              getNotice(
                s,
                t("syncrun_step1", {
                  serviceType: this.settings.serviceType,
                })
              );
            }
            break;

          case 2:
            if (this.settings.currLogLevel === "info") {
              // pass
            } else {
              getNotice(s, t("syncrun_step2"));
            }
            break;

          case 3:
            if (this.settings.currLogLevel === "info") {
              // pass
            } else {
              getNotice(s, t("syncrun_step3"));
            }
            break;

          case 4:
            if (this.settings.currLogLevel === "info") {
              // pass
            } else {
              getNotice(s, t("syncrun_step4"));
            }
            break;

          case 5:
            if (this.settings.currLogLevel === "info") {
              // pass
            } else {
              getNotice(s, t("syncrun_step5"));
            }
            break;

          case 6:
            if (this.settings.currLogLevel === "info") {
              // pass
            } else {
              getNotice(s, t("syncrun_step6"));
            }
            break;

          case 7:
            if (s === "dry") {
              if (this.settings.currLogLevel === "info") {
                getNotice(s, t("syncrun_shortstep2skip"));
              } else {
                getNotice(s, t("syncrun_step7skip"));
              }
            } else {
              if (this.settings.currLogLevel === "info") {
                // pass
              } else {
                getNotice(s, t("syncrun_step7"));
              }
            }
            break;

          case 8:
            if (this.settings.currLogLevel === "info") {
              getNotice(s, t("syncrun_shortstep2"));
            } else {
              getNotice(s, t("syncrun_step8"));
            }
            break;

          default:
            throw Error(`unknown step=${step} for showing notice`);
        }
      };

      const errNotifyFunc = async (s: SyncTriggerSourceType, error: Error) => {
        console.error(error);
        const { isFatalSyncError } =
          require("../pro/src/s3TurboSync") as typeof import("../pro/src/s3TurboSync");
        const isBackground = s !== "manual" && s !== "dry";
        // P4: Background syncs only pop Notices for fatal non-recoverable errors;
        // network/offline errors silently keep DirtyTracker queue & show status bar.
        if (isBackground && !isFatalSyncError(error)) {
          return;
        }
        if (error instanceof AggregateError) {
          for (const e of error.errors) {
            if (!isBackground || isFatalSyncError(e)) {
              new Notice(e.message, 10 * 1000);
            }
          }
        } else {
          new Notice(error?.message ?? "error while sync", 10 * 1000);
        }
      };

      const ribboonFunc = async (s: SyncTriggerSourceType, step: number) => {
        if (step === 1) {
          if (this.syncRibbon !== undefined) {
            setIcon(this.syncRibbon, iconNameSyncRunning);
            this.syncRibbon.setAttribute(
              "aria-label",
              t("syncrun_syncingribbon", {
                pluginName: this.manifest.name,
                triggerSource: s,
              })
            );
          }
        } else if (step === 8) {
          // last step
          if (this.syncRibbon !== undefined) {
            setIcon(this.syncRibbon, iconNameSyncWait);
            const originLabel = `${this.manifest.name}`;
            this.syncRibbon.setAttribute("aria-label", originLabel);
          }
        }
      };

      const statusBarFunc = async (
        s: SyncTriggerSourceType,
        step: number,
        everythingOk: boolean
      ) => {
        if (step === 1) {
          // change status to "syncing..." on statusbar
          this.updateLastSyncMsg(s, "syncing", -1, -1);
        } else if (step === 8 && everythingOk) {
          const ts = Date.now();
          await upsertLastSuccessSyncTimeByVault(
            this.db,
            this.vaultRandomID,
            ts
          );
          this.updateLastSyncMsg(s, "not_syncing", ts, null); // hack: 'not_syncing'
        } else if (!everythingOk) {
          const ts = Date.now();
          await upsertLastFailedSyncTimeByVault(
            this.db,
            this.vaultRandomID,
            ts
          );
          this.updateLastSyncMsg(s, "not_syncing", null, ts);
        }
      };

      const markIsSyncingFunc = async (isSyncing: boolean) => {
        this.isSyncing = isSyncing;
      };

      const callbackSyncProcess = async (
        s: SyncTriggerSourceType,
        realCounter: number,
        realTotalCount: number,
        pathName: string,
        decision: string
      ) => {
        this.setCurrSyncMsg(
          t,
          s,
          realCounter,
          realTotalCount,
          pathName,
          decision,
          triggerSource
        );
      };

      const configSaver = async () => await this.saveSettings();

      const turboOptions =
        this.settings.serviceType === "s3" &&
        this.settings.s3.syncEngineMode === "turbo"
          ? {
              dirtyTracker: this.dirtyTracker,
              echoFilter: this.echoFilter,
              forceFullReconcile: options?.forceFullReconcile ?? false,
              onDeferredRetry: () => {
                this.lifecycleScheduler?.notifyDeferredRetry();
              },
              safeWriteFile: async (
                path: string,
                content: ArrayBuffer,
                mtime: number | undefined,
                remoteDeviceId: string,
                writeOpts?: { isLocalModified?: boolean }
              ) => {
                const writer = this._ensureSafeWriter();
                const bridge = this._buildActiveEditorBridge(profileID);
                const res = await writer.applyRemoteFile(
                  path,
                  content,
                  mtime,
                  remoteDeviceId,
                  bridge,
                  writeOpts
                );
                if (res.status === "conflict_saved" && res.conflictPath) {
                  this.lastConflictHint = res.conflictPath;
                  this._updatePendingStatusBar();
                }
                return res;
              },
            }
          : undefined;

      await syncer(
        fsLocal,
        fsRemote,
        fsEncryptInstance,
        profiler,
        this.db,
        triggerSource,
        profileID,
        this.vaultRandomID,
        this.app.vault.configDir,
        this.settings,
        this.manifest.version,
        configSaver,
        getProtectError,
        markIsSyncingFunc,
        notifyFunc,
        errNotifyFunc,
        ribboonFunc,
        statusBarFunc,
        callbackSyncProcess,
        turboOptions
      );
    } finally {
      fsEncrypt?.closeResources();
      (profiler as Profiler | undefined)?.clear();
      this.isSyncing = false;
    }

    this.syncEvent?.trigger("SYNC_DONE");
  }

  async onload() {
    console.info(`loading plugin ${this.manifest.id}`);
    this.isUnloaded = false;

    const { iconSvgSyncWait, iconSvgSyncRunning, iconSvgLogs } = getIconSvg();

    addIcon(iconNameSyncWait, iconSvgSyncWait);
    addIcon(iconNameSyncRunning, iconSvgSyncRunning);
    addIcon(iconNameLogs, iconSvgLogs);

    this.oauth2Info = {
      verifier: "",
      helperModal: undefined,
      authDiv: undefined,
      revokeDiv: undefined,
      revokeAuthSetting: undefined,
    }; // init

    this.currSyncMsg = "";
    this.isSyncing = false;
    this.hasPendingSyncOnSave = false;

    this.syncEvent = new Events();

    await this.loadSettings();

    // lang should be load early, but after settings
    this.i18n = new I18n(this.settings.lang!, async (lang: LangTypeAndAuto) => {
      this.settings.lang = lang;
      await this.saveSettings();
    });
    const t = (x: TransItemType, vars?: any) => {
      return this.i18n.t(x, vars);
    };

    // Defer DB initialization, OAuth expiry check, .gitignore check, status bar
    // hydration, and history cleanup until workspace layout is ready so plugin
    // startup is never blocked on IndexedDB or filesystem writes.
    this.app.workspace.onLayoutReady(() => {
      void this._initDeferredStartup();
    });

    this.registerObsidianProtocolHandler(COMMAND_URI, async (inputParams) => {
      // console.debug(inputParams);
      const { importQrCodeUri } =
        require("./importExport") as typeof import("./importExport");
      const parsed = importQrCodeUri(inputParams, this.app.vault.getName());
      if (parsed.status === "error") {
        new Notice(parsed.message);
      } else {
        const copied = cloneDeep(parsed.result);
        // new Notice(JSON.stringify(copied))
        this.settings = Object.assign({}, this.settings, copied);
        this.saveSettings();
        new Notice(
          t("protocol_saveqr", {
            manifestName: this.manifest.name,
          })
        );
      }
    });

    this.registerObsidianProtocolHandler(
      COMMAND_CALLBACK,
      async (inputParams) => {
        new Notice(
          t("protocol_callbacknotsupported", {
            params: JSON.stringify(inputParams),
          })
        );
      }
    );

    if (
      !(
        typeof __REMOTELY_SAVE_S3_ONLY__ !== "undefined" &&
        __REMOTELY_SAVE_S3_ONLY__
      )
    ) {
      this.registerObsidianProtocolHandler(
        COMMAND_CALLBACK_DROPBOX,
        async (inputParams) => {
          if (
            inputParams.code !== undefined &&
            this.oauth2Info?.verifier !== undefined
          ) {
            if (this.oauth2Info.helperModal === undefined) {
              new Notice(t("protocol_dropbox_no_modal"));
              return;
            }
            this._updateOAuth2ModalStatus(t("protocol_dropbox_connecting"));

            const {
              sendAuthReq: sendAuthReqDropbox,
              setConfigBySuccessfullAuthInplace:
                setConfigBySuccessfullAuthInplaceDropbox,
            } = require("./fsDropbox") as typeof import("./fsDropbox");

            const authRes = await sendAuthReqDropbox(
              this.settings.dropbox.clientID,
              this.oauth2Info.verifier,
              inputParams.code,
              async (e: any) => {
                new Notice(t("protocol_dropbox_connect_fail"));
                new Notice(`${e}`);
                throw e;
              }
            );

            setConfigBySuccessfullAuthInplaceDropbox(
              this.settings.dropbox,
              authRes!,
              () => this.saveSettings()
            );

            const client = getClient(
              this.settings,
              this.app.vault.getName(),
              () => this.saveSettings()
            );
            const username = await client.getUserDisplayName();
            this.settings.dropbox.username = username;
            await this.saveSettings();

            new Notice(
              t("protocol_dropbox_connect_succ", {
                username: username,
              })
            );

            this._finishOAuth2UI({
              authHideClass: "dropbox-auth-button-hide",
              authShouldHide: this.settings.dropbox.username !== "",
              revokeHideClass: "dropbox-revoke-auth-button-hide",
              revokeShouldHide: this.settings.dropbox.username === "",
              revokeDesc: t("protocol_dropbox_connect_succ_revoke", {
                username: this.settings.dropbox.username,
              }),
            });
          } else {
            new Notice(t("protocol_dropbox_connect_fail"));
            throw Error(
              t("protocol_dropbox_connect_unknown", {
                params: JSON.stringify(inputParams),
              })
            );
          }
        }
      );

      this.registerObsidianProtocolHandler(
        COMMAND_CALLBACK_ONEDRIVE,
        async (inputParams) => {
          if (
            inputParams.code !== undefined &&
            this.oauth2Info?.verifier !== undefined
          ) {
            this._updateOAuth2ModalStatus(t("protocol_onedrive_connecting"));

            const {
              sendAuthReq: sendAuthReqOnedrive,
              setConfigBySuccessfullAuthInplace:
                setConfigBySuccessfullAuthInplaceOnedrive,
            } = require("./fsOnedrive") as typeof import("./fsOnedrive");

            const rsp = await sendAuthReqOnedrive(
              this.settings.onedrive.clientID,
              this.settings.onedrive.authority,
              inputParams.code,
              this.oauth2Info.verifier,
              async (e: any) => {
                new Notice(t("protocol_onedrive_connect_fail"));
                new Notice(`${e}`);
                throw e;
              }
            );

            if (rsp === undefined || (rsp as any).error !== undefined) {
              new Notice(`${JSON.stringify(rsp)}`);
              throw Error(`${JSON.stringify(rsp)}`);
            }

            setConfigBySuccessfullAuthInplaceOnedrive(
              this.settings.onedrive,
              rsp as any,
              () => this.saveSettings()
            );

            const client = getClient(
              this.settings,
              this.app.vault.getName(),
              () => this.saveSettings()
            );
            this.settings.onedrive.username = await client.getUserDisplayName();
            await this.saveSettings();

            this._finishOAuth2UI({
              authHideClass: "onedrive-auth-button-hide",
              authShouldHide: this.settings.onedrive.username !== "",
              revokeHideClass: "onedrive-revoke-auth-button-hide",
              revokeShouldHide: this.settings.onedrive.username === "",
              revokeDesc: t("protocol_onedrive_connect_succ_revoke", {
                username: this.settings.onedrive.username,
              }),
            });
          } else {
            new Notice(t("protocol_onedrive_connect_fail"));
            throw Error(
              t("protocol_onedrive_connect_unknown", {
                params: JSON.stringify(inputParams),
              })
            );
          }
        }
      );

      this.registerObsidianProtocolHandler(
        COMMAND_CALLBACK_ONEDRIVEFULL,
        async (inputParams) => {
          if (
            inputParams.code !== undefined &&
            this.oauth2Info?.verifier !== undefined
          ) {
            this._updateOAuth2ModalStatus(
              t("protocol_onedrivefull_connecting")
            );

            const {
              sendAuthReq: sendAuthReqOnedriveFull,
              setConfigBySuccessfullAuthInplace:
                setConfigBySuccessfullAuthInplaceOnedriveFull,
            } =
              require("../pro/src/fsOnedriveFull") as typeof import("../pro/src/fsOnedriveFull");

            const rsp = await sendAuthReqOnedriveFull(
              this.settings.onedrivefull.clientID,
              this.settings.onedrivefull.authority,
              inputParams.code,
              this.oauth2Info.verifier,
              async (e: any) => {
                new Notice(t("protocol_onedrivefull_connect_fail"));
                new Notice(`${e}`);
                throw e;
              }
            );

            if (rsp === undefined || (rsp as any).error !== undefined) {
              new Notice(`${JSON.stringify(rsp)}`);
              throw Error(`${JSON.stringify(rsp)}`);
            }

            setConfigBySuccessfullAuthInplaceOnedriveFull(
              this.settings.onedrivefull,
              rsp as any,
              () => this.saveSettings()
            );

            const client = getClient(
              this.settings,
              this.app.vault.getName(),
              () => this.saveSettings()
            );
            this.settings.onedrivefull.username =
              await client.getUserDisplayName();
            await this.saveSettings();

            this._finishOAuth2UI({
              authHideClass: "onedrivefull-auth-button-hide",
              authShouldHide: this.settings.onedrivefull.username !== "",
              revokeHideClass: "onedrivefull-revoke-auth-button-hide",
              revokeShouldHide: this.settings.onedrivefull.username === "",
              revokeDesc: t("protocol_onedrivefull_connect_succ_revoke", {
                username: this.settings.onedrivefull.username,
              }),
            });
          } else {
            new Notice(t("protocol_onedrivefull_connect_fail"));
            throw Error(
              t("protocol_onedrivefull_connect_unknown", {
                params: JSON.stringify(inputParams),
              })
            );
          }
        }
      );

      this.registerObsidianProtocolHandler(
        COMMAND_CALLBACK_PRO,
        async (inputParams) => {
          this._updateOAuth2ModalStatus(t("protocol_pro_connecting"));

          const {
            getAndSaveProEmail,
            getAndSaveProFeatures,
            sendAuthReq: sendAuthReqPro,
            setConfigBySuccessfullAuthInplace:
              setConfigBySuccessfullAuthInplacePro,
          } = require("../pro/src/account") as typeof import("../pro/src/account");

          const authRes = await sendAuthReqPro(
            this.oauth2Info.verifier || "verifier",
            inputParams.code,
            async (e: any) => {
              new Notice(t("protocol_pro_connect_fail"));
              new Notice(`${e}`);
              throw e;
            }
          );

          await setConfigBySuccessfullAuthInplacePro(
            this.settings.pro!,
            authRes,
            () => this.saveSettings()
          );

          await getAndSaveProFeatures(
            this.settings.pro!,
            this.manifest.version,
            () => this.saveSettings()
          );

          await getAndSaveProEmail(
            this.settings.pro!,
            this.manifest.version,
            () => this.saveSettings()
          );

          this._finishOAuth2UI({
            authHideClass: "pro-auth-button-hide",
            authShouldHide: this.settings.pro?.refreshToken !== "",
            revokeHideClass: "pro-revoke-auth-button-hide",
            revokeShouldHide: this.settings.pro?.email === "",
            revokeDesc: t("protocol_pro_connect_succ_revoke", {
              email: this.settings.pro?.email,
            }),
          });
        }
      );

      this.registerObsidianProtocolHandler(
        COMMAND_CALLBACK_BOX,
        async (inputParams) => {
          this._updateOAuth2ModalStatus(t("protocol_box_connecting"));

          const {
            sendAuthReq: sendAuthReqBox,
            setConfigBySuccessfullAuthInplace:
              setConfigBySuccessfullAuthInplaceBox,
          } = require("../pro/src/fsBox") as typeof import("../pro/src/fsBox");

          const authRes = await sendAuthReqBox(
            inputParams.code,
            async (e: any) => {
              new Notice(t("protocol_box_connect_fail"));
              new Notice(`${e}`);
              throw e;
            }
          );

          await setConfigBySuccessfullAuthInplaceBox(
            this.settings.box!,
            authRes,
            () => this.saveSettings()
          );

          this._finishOAuth2UI({
            authHideClass: "box-auth-button-hide",
            authShouldHide: this.settings.box?.refreshToken !== "",
            revokeHideClass: "box-revoke-auth-button-hide",
            revokeShouldHide: this.settings.box?.refreshToken === "",
            revokeDesc: t("protocol_box_connect_succ_revoke"),
          });
        }
      );

      this.registerObsidianProtocolHandler(
        COMMAND_CALLBACK_PCLOUD,
        async (inputParams) => {
          this._updateOAuth2ModalStatus(t("protocol_pcloud_connecting"));

          const {
            sendAuthReq: sendAuthReqPCloud,
            setConfigBySuccessfullAuthInplace:
              setConfigBySuccessfullAuthInplacePCloud,
          } =
            require("../pro/src/fsPCloud") as typeof import("../pro/src/fsPCloud");

          const authRes = await sendAuthReqPCloud(
            inputParams.hostname,
            inputParams.code,
            async (e: any) => {
              new Notice(t("protocol_pcloud_connect_fail"));
              new Notice(`${e}`);
              throw e;
            }
          );

          await setConfigBySuccessfullAuthInplacePCloud(
            this.settings.pcloud!,
            inputParams as any,
            authRes,
            () => this.saveSettings()
          );

          this._finishOAuth2UI({
            authHideClass: "pcloud-auth-button-hide",
            authShouldHide: this.settings.pcloud?.accessToken !== "",
            revokeHideClass: "pcloud-revoke-auth-button-hide",
            revokeShouldHide: this.settings.pcloud?.accessToken === "",
            revokeDesc: t("protocol_pcloud_connect_succ_revoke"),
          });
        }
      );

      this.registerObsidianProtocolHandler(
        COMMAND_CALLBACK_YANDEXDISK,
        async (inputParams) => {
          this._updateOAuth2ModalStatus(t("protocol_yandexdisk_connecting"));

          const {
            sendAuthReq: sendAuthReqYandexDisk,
            setConfigBySuccessfullAuthInplace:
              setConfigBySuccessfullAuthInplaceYandexDisk,
          } =
            require("../pro/src/fsYandexDisk") as typeof import("../pro/src/fsYandexDisk");

          const authRes = await sendAuthReqYandexDisk(
            inputParams.code,
            async (e: any) => {
              new Notice(t("protocol_yandexdisk_connect_fail"));
              new Notice(`${e}`);
              throw e;
            }
          );

          await setConfigBySuccessfullAuthInplaceYandexDisk(
            this.settings.yandexdisk!,
            authRes,
            () => this.saveSettings()
          );

          this._finishOAuth2UI({
            authHideClass: "yandexdisk-auth-button-hide",
            authShouldHide: this.settings.yandexdisk?.refreshToken !== "",
            revokeHideClass: "yandexdisk-revoke-auth-button-hide",
            revokeShouldHide: this.settings.yandexdisk?.refreshToken === "",
            revokeDesc: t("protocol_yandexdisk_connect_succ_revoke"),
          });
        }
      );

      this.registerObsidianProtocolHandler(
        COMMAND_CALLBACK_KOOFR,
        async (inputParams) => {
          this._updateOAuth2ModalStatus(t("protocol_koofr_connecting"));

          const {
            sendAuthReq: sendAuthReqKoofr,
            setConfigBySuccessfullAuthInplace:
              setConfigBySuccessfullAuthInplaceKoofr,
          } =
            require("../pro/src/fsKoofr") as typeof import("../pro/src/fsKoofr");

          const authRes = await sendAuthReqKoofr(
            this.settings.koofr.api,
            inputParams.code,
            async (e: any) => {
              new Notice(t("protocol_koofr_connect_fail"));
              new Notice(`${e}`);
              throw e;
            },
            true
          );

          await setConfigBySuccessfullAuthInplaceKoofr(
            this.settings.koofr!,
            authRes!,
            () => this.saveSettings()
          );

          this._finishOAuth2UI({
            authHideClass: "koofr-auth-button-hide",
            authShouldHide: this.settings.koofr?.refreshToken !== "",
            revokeHideClass: "koofr-revoke-auth-button-hide",
            revokeShouldHide: this.settings.koofr?.refreshToken === "",
            revokeDesc: t("protocol_koofr_connect_succ_revoke"),
          });
        }
      );
    }

    this.syncRibbon = this.addRibbonIcon(
      iconNameSyncWait,
      `${this.manifest.name}`,
      async () => this.syncRun("manual")
    );

    this.enableMobileStatusBarIfSet();

    // Create Status Bar Item
    if (
      (!Platform.isMobile ||
        (Platform.isMobile && this.settings.enableMobileStatusBar)) &&
      this.settings.enableStatusBarInfo === true
    ) {
      const statusBarItem = this.addStatusBarItem();
      this.statusBarElement = statusBarItem.createEl("span");
      this.statusBarElement.setAttribute("data-tooltip-position", "top");

      // Hydrated once _initDeferredStartup() finishes DB init; refreshed every 30s.
      this.registerInterval(
        window.setInterval(async () => {
          if (!this.isSyncing && this.db !== undefined && this.vaultRandomID) {
            this.updateLastSyncMsg(
              undefined,
              "not_syncing",
              await getLastSuccessSyncTimeByVault(this.db, this.vaultRandomID),
              await getLastFailedSyncTimeByVault(this.db, this.vaultRandomID)
            );
          }
        }, 1000 * 30)
      );
    }

    this.addCommand({
      id: "start-sync",
      name: t("command_startsync"),
      icon: iconNameSyncWait,
      callback: async () => {
        this.syncRun("manual");
      },
    });

    this.addCommand({
      id: "start-sync-dry-run",
      name: t("command_drynrun"),
      icon: iconNameSyncWait,
      callback: async () => {
        this.syncRun("dry");
      },
    });

    this.addCommand({
      id: "s3-force-full-reconcile",
      name: t("command_s3_reconcile"),
      icon: iconNameSyncWait,
      callback: async () => {
        this.syncRun("manual", { forceFullReconcile: true });
      },
    });

    this.addCommand({
      id: "export-sync-plans-1-only-change",
      name: t("command_exportsyncplans_1_only_change"),
      icon: iconNameLogs,
      callback: async () => {
        await this.ensureDBReady();
        const { exportVaultSyncPlansToFiles } =
          require("./debugMode") as typeof import("./debugMode");
        await exportVaultSyncPlansToFiles(
          this.db,
          this.app.vault,
          this.vaultRandomID,
          1,
          true
        );
        new Notice(t("settings_syncplans_notice"));
      },
    });

    this.addCommand({
      id: "export-sync-plans-1",
      name: t("command_exportsyncplans_1"),
      icon: iconNameLogs,
      callback: async () => {
        await this.ensureDBReady();
        const { exportVaultSyncPlansToFiles } =
          require("./debugMode") as typeof import("./debugMode");
        await exportVaultSyncPlansToFiles(
          this.db,
          this.app.vault,
          this.vaultRandomID,
          1,
          false
        );
        new Notice(t("settings_syncplans_notice"));
      },
    });

    this.addCommand({
      id: "export-sync-plans-5",
      name: t("command_exportsyncplans_5"),
      icon: iconNameLogs,
      callback: async () => {
        await this.ensureDBReady();
        const { exportVaultSyncPlansToFiles } =
          require("./debugMode") as typeof import("./debugMode");
        await exportVaultSyncPlansToFiles(
          this.db,
          this.app.vault,
          this.vaultRandomID,
          5,
          false
        );
        new Notice(t("settings_syncplans_notice"));
      },
    });

    this.addCommand({
      id: "export-sync-plans-all",
      name: t("command_exportsyncplans_all"),
      icon: iconNameLogs,
      callback: async () => {
        await this.ensureDBReady();
        const { exportVaultSyncPlansToFiles } =
          require("./debugMode") as typeof import("./debugMode");
        await exportVaultSyncPlansToFiles(
          this.db,
          this.app.vault,
          this.vaultRandomID,
          -1,
          false
        );
        new Notice(t("settings_syncplans_notice"));
      },
    });

    this.addSettingTab(new RemotelySaveSettingTab(this.app, this));

    // this.registerDomEvent(document, "click", (evt: MouseEvent) => {
    //   console.info("click", evt);
    // });

    this.enableCheckingFileStat();

    if (!this.settings.agreeToUseSyncV3) {
      const { SyncAlgoV3Modal } =
        require("./syncAlgoV3Notice") as typeof import("./syncAlgoV3Notice");
      const syncAlgoV3Modal = new SyncAlgoV3Modal(this.app, this);
      syncAlgoV3Modal.open();
    } else {
      this.enableAutoSyncIfSet();
      this.enableInitSyncIfSet();
      this.refreshSyncSchedulers();
    }
  }

  async onunload() {
    console.info(`unloading plugin ${this.manifest.id}`);
    this.isUnloaded = true;
    this.syncRibbon = undefined;
    this._clearSyncOnSaveListeners();
    this._clearSeamlessSyncListeners();
    this.echoFilter.clear();
    this.dirtyTracker.dispose();
    this.safeWriter?.dispose();
    this.safeWriter = undefined;
    try {
      const { clearWarmCipherCache } =
        require("./encryptRClone") as typeof import("./encryptRClone");
      clearWarmCipherCache();
    } catch {
      // ignore
    }
    if (this.initRunTimeoutID !== undefined) {
      window.clearTimeout(this.initRunTimeoutID);
      this.initRunTimeoutID = undefined;
    }
    if (this.autoRunIntervalID !== undefined) {
      window.clearInterval(this.autoRunIntervalID);
      this.autoRunIntervalID = undefined;
    }
    if (this.appContainerObserver !== undefined) {
      this.appContainerObserver.disconnect();
      this.appContainerObserver = undefined;
    }
    if (this.oauth2Info !== undefined) {
      this.oauth2Info.helperModal = undefined;
      this.oauth2Info = {
        verifier: "",
        helperModal: undefined,
        authDiv: undefined,
        revokeDiv: undefined,
        revokeAuthSetting: undefined,
      };
    }
  }

  async loadSettings() {
    const rawLoaded = await this.loadData();
    const normalizedLoaded = messyConfigToNormal(rawLoaded);
    let dirty = rawLoaded === null || rawLoaded === undefined;

    if (!dirty && normalizedLoaded !== undefined && normalizedLoaded !== null) {
      for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (!(k in normalizedLoaded)) {
          dirty = true;
          break;
        }
      }
    }

    this.settings = Object.assign(
      {},
      cloneDeep(DEFAULT_SETTINGS),
      normalizedLoaded
    );

    if (this.settings.syncBookmarks === undefined) {
      this.settings.syncBookmarks = false;
      dirty = true;
    }

    if (this.settings.dropbox.clientID === "") {
      if (DEFAULT_SETTINGS.dropbox.clientID !== "") {
        this.settings.dropbox.clientID = DEFAULT_SETTINGS.dropbox.clientID;
        dirty = true;
      }
    }
    if (this.settings.dropbox.remoteBaseDir === undefined) {
      this.settings.dropbox.remoteBaseDir = "";
      dirty = true;
    }

    if (this.settings.onedrive.clientID === "") {
      if (DEFAULT_SETTINGS.onedrive.clientID !== "") {
        this.settings.onedrive.clientID = DEFAULT_SETTINGS.onedrive.clientID;
        dirty = true;
      }
    }
    if (this.settings.onedrive.authority === "") {
      if (DEFAULT_SETTINGS.onedrive.authority !== "") {
        this.settings.onedrive.authority = DEFAULT_SETTINGS.onedrive.authority;
        dirty = true;
      }
    }
    if (this.settings.onedrive.remoteBaseDir === undefined) {
      this.settings.onedrive.remoteBaseDir = "";
      dirty = true;
    }
    if (this.settings.onedrive.emptyFile === undefined) {
      this.settings.onedrive.emptyFile = "skip";
      dirty = true;
    }
    if (this.settings.onedrive.kind === undefined) {
      this.settings.onedrive.kind = "onedrive";
      dirty = true;
    }

    if (this.settings.onedrivefull === undefined) {
      this.settings.onedrivefull = cloneDeep(DEFAULT_ONEDRIVEFULL_CONFIG);
      dirty = true;
    }

    if (this.settings.webdav.manualRecursive === undefined) {
      this.settings.webdav.manualRecursive = true;
      dirty = true;
    }
    if (
      this.settings.webdav.depth === undefined ||
      this.settings.webdav.depth === "auto" ||
      this.settings.webdav.depth === "auto_1" ||
      this.settings.webdav.depth === "auto_infinity" ||
      this.settings.webdav.depth === "auto_unknown"
    ) {
      // auto is deprecated as of 20240116
      this.settings.webdav.depth = "manual_1";
      this.settings.webdav.manualRecursive = true;
      dirty = true;
    }
    if (this.settings.webdav.remoteBaseDir === undefined) {
      this.settings.webdav.remoteBaseDir = "";
      dirty = true;
    }
    if (this.settings.webdav.customHeaders === undefined) {
      this.settings.webdav.customHeaders = "";
      dirty = true;
    }
    if (this.settings.s3.partsConcurrency === undefined) {
      this.settings.s3.partsConcurrency = 20;
      dirty = true;
    }
    if (this.settings.s3.forcePathStyle === undefined) {
      this.settings.s3.forcePathStyle = false;
      dirty = true;
    }
    if (this.settings.s3.remotePrefix === undefined) {
      this.settings.s3.remotePrefix = "";
      dirty = true;
    }
    if (this.settings.s3.useAccurateMTime === undefined) {
      // it causes money, so disable it by default
      this.settings.s3.useAccurateMTime = false;
      dirty = true;
    }
    if (this.settings.s3.generateFolderObject === undefined) {
      this.settings.s3.generateFolderObject = false;
      dirty = true;
    }
    if (this.settings.s3.enableConditionalPut === undefined) {
      this.settings.s3.enableConditionalPut = false;
      dirty = true;
    }
    if (this.settings.s3.enableUnsignedPayload === undefined) {
      this.settings.s3.enableUnsignedPayload = true;
      dirty = true;
    }
    if (this.settings.s3.syncEngineMode === undefined) {
      this.settings.s3.syncEngineMode = "turbo";
      dirty = true;
    }
    if (this.settings.s3.seamlessBackgroundSync === undefined) {
      this.settings.s3.seamlessBackgroundSync = true;
      dirty = true;
    }
    if (this.settings.ignorePaths === undefined) {
      this.settings.ignorePaths = [];
      dirty = true;
    }
    if (this.settings.onlyAllowPaths === undefined) {
      this.settings.onlyAllowPaths = [];
      dirty = true;
    }
    if (this.settings.enableStatusBarInfo === undefined) {
      this.settings.enableStatusBarInfo = true;
      dirty = true;
    }
    if (this.settings.syncOnSaveAfterMilliseconds === undefined) {
      this.settings.syncOnSaveAfterMilliseconds = -1;
      dirty = true;
    }
    if (this.settings.deleteToWhere === undefined) {
      this.settings.deleteToWhere = "system";
      dirty = true;
    }
    if (this.settings.logToDB !== false) {
      this.settings.logToDB = false; // deprecated as of 20240113
      dirty = true;
    }

    if (requireApiVersion(API_VER_ENSURE_REQURL_OK)) {
      if (this.settings.s3.bypassCorsLocally !== true) {
        this.settings.s3.bypassCorsLocally = true; // deprecated as of 20240113
        dirty = true;
      }
    }

    if (this.settings.agreeToUseSyncV3 === undefined) {
      this.settings.agreeToUseSyncV3 = false;
      dirty = true;
    }
    if (this.settings.conflictAction === undefined) {
      this.settings.conflictAction = "keep_newer";
      dirty = true;
    }
    if (this.settings.howToCleanEmptyFolder === undefined) {
      this.settings.howToCleanEmptyFolder = "clean_both";
      dirty = true;
    }
    if (this.settings.protectModifyPercentage === undefined) {
      this.settings.protectModifyPercentage = 50;
      dirty = true;
    }
    if (this.settings.syncDirection === undefined) {
      this.settings.syncDirection = "bidirectional";
      dirty = true;
    }

    if (this.settings.obfuscateSettingFile === undefined) {
      this.settings.obfuscateSettingFile = true;
      dirty = true;
    }

    if (this.settings.enableMobileStatusBar === undefined) {
      this.settings.enableMobileStatusBar = false;
      dirty = true;
    }

    if (
      this.settings.encryptionMethod === undefined ||
      this.settings.encryptionMethod === "unknown"
    ) {
      if (
        this.settings.password === undefined ||
        this.settings.password === ""
      ) {
        // we have a preferred way
        this.settings.encryptionMethod = "rclone-base64";
      } else {
        // likely to be inherited from the old version
        this.settings.encryptionMethod = "openssl-base64";
      }
      dirty = true;
    }

    if (this.settings.profiler === undefined) {
      this.settings.profiler = cloneDeep(DEFAULT_PROFILER_CONFIG);
      dirty = true;
    }
    if (this.settings.profiler.enable === undefined) {
      this.settings.profiler.enable = false;
      dirty = true;
    }
    if (this.settings.profiler.enablePrinting === undefined) {
      this.settings.profiler.enablePrinting = false;
      dirty = true;
    }
    if (this.settings.profiler.recordSize === undefined) {
      this.settings.profiler.recordSize = false;
      dirty = true;
    }

    if (this.settings.googledrive === undefined) {
      this.settings.googledrive = cloneDeep(DEFAULT_GOOGLEDRIVE_CONFIG);
      dirty = true;
    }

    if (this.settings.box === undefined) {
      this.settings.box = cloneDeep(DEFAULT_BOX_CONFIG);
      dirty = true;
    }

    if (this.settings.pcloud === undefined) {
      this.settings.pcloud = cloneDeep(DEFAULT_PCLOUD_CONFIG);
      dirty = true;
    }

    if (this.settings.yandexdisk === undefined) {
      this.settings.yandexdisk = cloneDeep(DEFAULT_YANDEXDISK_CONFIG);
      dirty = true;
    }

    if (this.settings.koofr === undefined) {
      this.settings.koofr = cloneDeep(DEFAULT_KOOFR_CONFIG);
      dirty = true;
    }

    if (this.settings.azureblobstorage === undefined) {
      this.settings.azureblobstorage = cloneDeep(
        DEFAULT_AZUREBLOBSTORAGE_CONFIG
      );
      dirty = true;
    }

    if (this.settings.pro === undefined) {
      this.settings.pro = cloneDeep(DEFAULT_PRO_CONFIG);
      dirty = true;
    }

    if (dirty) {
      await this.saveSettings();
    }
  }

  async saveSettings() {
    if (this.settings.obfuscateSettingFile) {
      await this.saveData(normalConfigToMessy(this.settings));
    } else {
      await this.saveData(this.settings);
    }
  }

  /**
   * After 202403 the data should be of profile based.
   */
  getCurrProfileID() {
    if (this.settings.serviceType !== undefined) {
      return `${this.settings.serviceType}-default-1`;
    } else {
      throw Error("unknown serviceType in the setting!");
    }
  }

  _updateOAuth2ModalStatus(message: string) {
    if (this.oauth2Info.helperModal === undefined) {
      return;
    }
    const contentEl = this.oauth2Info.helperModal.contentEl;
    contentEl.empty();
    for (const line of message.split("\n")) {
      contentEl.createEl("p", { text: line });
    }
  }

  _finishOAuth2UI(opts: {
    authHideClass: string;
    authShouldHide: boolean;
    revokeHideClass: string;
    revokeShouldHide: boolean;
    revokeDesc: string;
  }) {
    this.oauth2Info.verifier = "";
    this.oauth2Info.helperModal?.close();
    this.oauth2Info.helperModal = undefined;

    this.oauth2Info.authDiv?.toggleClass(
      opts.authHideClass,
      opts.authShouldHide
    );
    this.oauth2Info.authDiv = undefined;

    this.oauth2Info.revokeAuthSetting?.setDesc(opts.revokeDesc);
    this.oauth2Info.revokeAuthSetting = undefined;

    this.oauth2Info.revokeDiv?.toggleClass(
      opts.revokeHideClass,
      opts.revokeShouldHide
    );
    this.oauth2Info.revokeDiv = undefined;
  }

  async checkIfOauthExpires() {
    let needSave = false;
    const current = Date.now();
    const THIRTY_DAYS_MS = 1000 * 60 * 60 * 24 * 30;

    // backfill old version settings missing credentialsShouldBeDeletedAtTime
    for (const cfg of [this.settings.dropbox, this.settings.onedrive]) {
      if (
        cfg.refreshToken !== "" &&
        cfg.credentialsShouldBeDeletedAtTime === undefined
      ) {
        cfg.credentialsShouldBeDeletedAtTime = current + THIRTY_DAYS_MS;
        needSave = true;
      }
    }

    const expiryChecks: {
      label: string;
      hasToken: () => boolean;
      getExpireAt: () => number | undefined;
      reset: () => void;
    }[] = [
      {
        label: "Dropbox",
        hasToken: () => this.settings.dropbox.refreshToken !== "",
        getExpireAt: () =>
          this.settings.dropbox.credentialsShouldBeDeletedAtTime,
        reset: () => {
          this.settings.dropbox = cloneDeep(DEFAULT_DROPBOX_CONFIG);
        },
      },
      {
        label: "OneDrive (App Folder)",
        hasToken: () => this.settings.onedrive.refreshToken !== "",
        getExpireAt: () =>
          this.settings.onedrive.credentialsShouldBeDeletedAtTime,
        reset: () => {
          this.settings.onedrive = cloneDeep(DEFAULT_ONEDRIVE_CONFIG);
        },
      },
      {
        label: "OneDrive (Full)",
        hasToken: () => this.settings.onedrivefull.refreshToken !== "",
        getExpireAt: () =>
          this.settings.onedrivefull.credentialsShouldBeDeletedAtTime,
        reset: () => {
          this.settings.onedrivefull = cloneDeep(DEFAULT_ONEDRIVEFULL_CONFIG);
        },
      },
      {
        label: "Google Drive",
        hasToken: () => this.settings.googledrive.refreshToken !== "",
        getExpireAt: () =>
          this.settings.googledrive.credentialsShouldBeDeletedAtTimeMs,
        reset: () => {
          this.settings.googledrive = cloneDeep(DEFAULT_GOOGLEDRIVE_CONFIG);
        },
      },
      {
        label: "Box",
        hasToken: () => this.settings.box.refreshToken !== "",
        getExpireAt: () => this.settings.box.credentialsShouldBeDeletedAtTimeMs,
        reset: () => {
          this.settings.box = cloneDeep(DEFAULT_BOX_CONFIG);
        },
      },
      {
        label: "pCloud",
        hasToken: () => this.settings.pcloud.accessToken !== "",
        getExpireAt: () =>
          this.settings.pcloud.credentialsShouldBeDeletedAtTimeMs,
        reset: () => {
          this.settings.pcloud = cloneDeep(DEFAULT_PCLOUD_CONFIG);
        },
      },
      {
        label: "Yandex Disk",
        hasToken: () => this.settings.yandexdisk.refreshToken !== "",
        getExpireAt: () =>
          this.settings.yandexdisk.credentialsShouldBeDeletedAtTimeMs,
        reset: () => {
          this.settings.yandexdisk = cloneDeep(DEFAULT_YANDEXDISK_CONFIG);
        },
      },
      {
        label: "koofr",
        hasToken: () => this.settings.koofr.refreshToken !== "",
        getExpireAt: () =>
          this.settings.koofr.credentialsShouldBeDeletedAtTimeMs,
        reset: () => {
          this.settings.koofr = cloneDeep(DEFAULT_KOOFR_CONFIG);
        },
      },
    ];

    const expiredLabels: string[] = [];
    for (const item of expiryChecks) {
      const expireAt = item.getExpireAt();
      if (item.hasToken() && expireAt !== undefined && current >= expireAt) {
        console.warn(`${item.label} expired`);
        expiredLabels.push(item.label);
        item.reset();
        needSave = true;
      }
    }

    if (this.settings.pro === undefined) {
      this.settings.pro = cloneDeep(DEFAULT_PRO_CONFIG);
    }

    if (needSave) {
      await this.saveSettings();
    }

    for (const label of expiredLabels) {
      new Notice(
        `${this.manifest.name}: You haven't manually auth ${label} for many days, you need to re-auth it again.`,
        6000
      );
    }
  }

  async getVaultRandomIDFromOldConfigFile() {
    let vaultRandomID = "";
    if (this.settings.vaultRandomID !== undefined) {
      // In old version, the vault id is saved in data.json
      // But we want to store it in localForage later
      if (this.settings.vaultRandomID !== "") {
        // a real string was assigned before
        vaultRandomID = this.settings.vaultRandomID;
      }
      console.debug("vaultRandomID is no longer saved in data.json");
      delete this.settings.vaultRandomID;
      await this.saveSettings();
    }
    return vaultRandomID;
  }

  async trash(x: string) {
    if (this.settings.deleteToWhere === "obsidian") {
      await this.app.vault.adapter.trashLocal(x);
    } else {
      // "system"
      if (!(await this.app.vault.adapter.trashSystem(x))) {
        await this.app.vault.adapter.trashLocal(x);
      }
    }
  }

  getVaultBasePath() {
    if (this.app.vault.adapter instanceof FileSystemAdapter) {
      // in desktop
      return this.app.vault.adapter.getBasePath().split("?")[0];
    } else {
      // in mobile
      return this.app.vault.adapter.getResourcePath("").split("?")[0];
    }
  }

  async prepareDBAndVaultRandomID(
    vaultBasePath: string,
    vaultRandomIDFromOldConfigFile: string,
    profileID: string
  ) {
    const { db, vaultRandomID } = await prepareDBs(
      vaultBasePath,
      vaultRandomIDFromOldConfigFile,
      profileID
    );
    this.db = db;
    this.vaultRandomID = vaultRandomID;
  }

  enableAutoSyncIfSet() {
    if (
      this.settings.autoRunEveryMilliseconds !== undefined &&
      this.settings.autoRunEveryMilliseconds !== null &&
      this.settings.autoRunEveryMilliseconds > 0
    ) {
      this.app.workspace.onLayoutReady(() => {
        const intervalID = window.setInterval(() => {
          this.syncRun("auto");
        }, this.settings.autoRunEveryMilliseconds);
        this.autoRunIntervalID = intervalID;
        this.registerInterval(intervalID);
      });
    }
  }

  enableInitSyncIfSet() {
    if (
      this.settings.initRunAfterMilliseconds !== undefined &&
      this.settings.initRunAfterMilliseconds !== null &&
      this.settings.initRunAfterMilliseconds > 0
    ) {
      this.app.workspace.onLayoutReady(() => {
        if (this.initRunTimeoutID !== undefined) {
          window.clearTimeout(this.initRunTimeoutID);
        }
        this.initRunTimeoutID = window.setTimeout(() => {
          this.initRunTimeoutID = undefined;
          this.syncRun("auto_once_init");
        }, this.settings.initRunAfterMilliseconds);
      });
    }
  }

  async _checkCurrFileModified(
    caller: "SYNC" | "FILE_CHANGES",
    changedFile?: TAbstractFile,
    forceSync = false
  ) {
    console.debug(`inside checkCurrFileModified`);

    if (caller === "SYNC") {
      if (this.isSyncing) {
        this.hasPendingSyncOnSave = true;
        return;
      }
      if (this.hasPendingSyncOnSave) {
        this.hasPendingSyncOnSave = false;
        await this.syncRun("auto_sync_on_save");
      }
      return;
    }

    const targetFile = changedFile ?? this.app.workspace.getActiveFile();
    if (!targetFile && !forceSync) {
      console.debug(`no targetFile here`);
      return;
    }

    let shouldSync = forceSync;
    if (!shouldSync && targetFile instanceof TFile) {
      await this.ensureDBReady();
      const lastModified = targetFile.stat.mtime;
      const lastSuccessSyncMillis = await getLastSuccessSyncTimeByVault(
        this.db,
        this.vaultRandomID
      );
      console.debug(
        `lastModified=${lastModified}, lastSuccessSyncMillis=${lastSuccessSyncMillis}`
      );
      shouldSync = lastModified > (lastSuccessSyncMillis ?? 1);
    } else if (!shouldSync) {
      shouldSync = true;
    }

    if (shouldSync) {
      if (this.isSyncing) {
        this.hasPendingSyncOnSave = true;
        return;
      }
      this.hasPendingSyncOnSave = false;
      await this.syncRun("auto_sync_on_save");
    }
  }

  _syncOnSaveEvent1 = () => {
    this._checkCurrFileModified("SYNC");
  };

  _clearSyncOnSaveListeners() {
    this.debouncedSyncOnSave?.cancel();
    this.debouncedSyncOnSave = undefined;

    if (this.syncOnSaveDoneEventRef !== undefined) {
      this.syncEvent?.offref(this.syncOnSaveDoneEventRef);
      this.syncOnSaveDoneEventRef = undefined;
    }
    for (const ref of this.syncOnSaveVaultEventRefs) {
      this.app.vault.offref(ref);
    }
    this.syncOnSaveVaultEventRefs = [];
  }

  refreshSyncSchedulers(): void {
    this.enableSeamlessSyncIfSet();
    this.toggleSyncOnSaveIfSet();
  }

  private _ensureSafeWriter() {
    if (this.safeWriter === undefined) {
      const { ActiveEditorSafeWriter } =
        require("./editorSafeWriter") as typeof import("./editorSafeWriter");
      this.safeWriter = new ActiveEditorSafeWriter({
        getLastKeystrokeAtMs: () => this.lastKeystrokeAtMs,
      });
    }
    return this.safeWriter;
  }

  private _buildActiveEditorBridge(profileID: string) {
    return {
      getActivePath: () => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        return view?.file?.path;
      },
      getActiveEditorState: () => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view?.editor) {
          return undefined;
        }
        return {
          text: view.editor.getValue(),
          cursor: view.editor.getCursor(),
        };
      },
      applyToActiveEditor: async (
        path: string,
        newText: string,
        restoreCursor: { line: number; ch: number }
      ) => {
        const af = this.app.vault.getAbstractFileByPath(path);
        if (af instanceof TFile) {
          const byteLen = new TextEncoder().encode(newText).byteLength;
          this.echoFilter.expectWrite(path, Date.now(), byteLen);
          await this.app.vault.process(af, () => newText);
          // Refresh fingerprint with exact post-write stat from Obsidian
          this.echoFilter.expectWrite(path, af.stat.mtime, af.stat.size);
          const view = this.app.workspace.getActiveViewOfType(MarkdownView);
          if (view?.file?.path === path && view.editor) {
            view.editor.setCursor(restoreCursor);
          }
        }
      },
      writeBinary: async (
        path: string,
        content: ArrayBuffer,
        mtime?: number
      ) => {
        await mkdirpInVault(path, this.app.vault);
        const effMtime = mtime ?? Date.now();
        this.echoFilter.expectWrite(path, effMtime, content.byteLength);
        await this.app.vault.adapter.writeBinary(
          path,
          content,
          mtime ? { mtime, ctime: mtime } : undefined
        );
      },
      readText: async (path: string) => {
        try {
          if (await this.app.vault.adapter.exists(path)) {
            return await this.app.vault.adapter.read(path);
          }
        } catch {
          // ignore
        }
        return undefined;
      },
      exists: async (path: string) => {
        return await this.app.vault.adapter.exists(path);
      },
      getBaseText: async (path: string) => {
        if (this.settings.conflictAction !== "smart_conflict") {
          return undefined;
        }
        try {
          const { getFileContentHistoryByVaultAndProfile } =
            require("../pro/src/localdb") as typeof import("../pro/src/localdb");
          const buf = await getFileContentHistoryByVaultAndProfile(
            this.db,
            this.vaultRandomID,
            profileID,
            { key: path, keyRaw: path, sizeRaw: 0 }
          );
          if (!buf) {
            return undefined;
          }
          return new TextDecoder("utf-8").decode(buf);
        } catch {
          return undefined;
        }
      },
    };
  }

  private _updatePendingStatusBar(): void {
    if (this.statusBarElement === undefined || this.isSyncing) {
      return;
    }
    const t = (x: TransItemType, vars?: any) => this.i18n.t(x, vars);
    const pending = this.dirtyTracker.pendingCount();
    if (this.lastConflictHint) {
      const hint = this.lastConflictHint;
      this.statusBarElement.setText(t("statusbar_conflict_saved"));
      this.statusBarElement.setAttribute(
        "aria-label",
        t("statusbar_conflict_saved_label", { path: hint })
      );
      return;
    }
    if (pending > 0) {
      this.statusBarElement.setText(
        t("statusbar_pending_sync", { count: pending })
      );
      this.statusBarElement.setAttribute(
        "aria-label",
        t("statusbar_pending_sync_label", { count: pending })
      );
    }
  }

  _clearSeamlessSyncListeners(): void {
    this.lifecycleScheduler?.dispose();
    this.lifecycleScheduler = undefined;
    for (const ref of this.seamlessVaultRefs) {
      this.app.vault.offref(ref);
    }
    for (const ref of this.seamlessWorkspaceRefs) {
      this.app.workspace.offref(ref);
    }
    for (const ref of this.seamlessSyncEventRefs) {
      this.syncEvent?.offref(ref);
    }
    this.seamlessVaultRefs = [];
    this.seamlessWorkspaceRefs = [];
    this.seamlessSyncEventRefs = [];
    for (const cleanup of this.seamlessDomCleanupFns) {
      cleanup();
    }
    this.seamlessDomCleanupFns = [];
  }

  enableSeamlessSyncIfSet(): void {
    this._clearSeamlessSyncListeners();
    const shouldEnable =
      this.settings.agreeToUseSyncV3 &&
      this.settings.serviceType === "s3" &&
      this.settings.s3.syncEngineMode === "turbo" &&
      this.settings.s3.seamlessBackgroundSync !== false;

    if (!shouldEnable) {
      return;
    }

    const scheduler = new LifecycleScheduler({
      onTrigger: () => {
        if (this.isUnloaded) {
          return;
        }
        if (this.isSyncing) {
          this.hasPendingSyncOnSave = true;
          return;
        }
        this.hasPendingSyncOnSave = false;
        this.lastConflictHint = undefined;
        void this.syncRun("auto_sync_on_save");
      },
    });
    this.lifecycleScheduler = scheduler;

    this.app.workspace.onLayoutReady(() => {
      if (this.lifecycleScheduler !== scheduler || this.isUnloaded) {
        return;
      }

      const isTrackablePath = (p: string): boolean => {
        return p !== "" && p !== "/" && !p.startsWith(`${RS_META_FOLDER}/`);
      };

      const onModify = (file: TAbstractFile) => {
        if (file instanceof TFolder) {
          return;
        }
        const canonical = toCanonicalVaultPath(file.path, false);
        if (!isTrackablePath(canonical)) {
          return;
        }
        const stat = file instanceof TFile ? file.stat : undefined;
        if (this.echoFilter.consumeWriteEcho(canonical, stat)) {
          return;
        }
        this.dirtyTracker.markModify(canonical);
        this._updatePendingStatusBar();
        scheduler.notifyModify();
      };
      const onCreate = (file: TAbstractFile) => {
        const isFolder = file instanceof TFolder;
        const canonical = toCanonicalVaultPath(file.path, isFolder);
        if (!isTrackablePath(canonical)) {
          return;
        }
        if (isFolder) {
          if (this.echoFilter.consumeMkdirEcho(canonical)) {
            return;
          }
        } else {
          const stat = file instanceof TFile ? file.stat : undefined;
          if (this.echoFilter.consumeWriteEcho(canonical, stat)) {
            return;
          }
        }
        this.dirtyTracker.markCreate(canonical);
        this._updatePendingStatusBar();
        scheduler.notifyStructuralChange();
      };
      const onDelete = (file: TAbstractFile) => {
        const isFolder = file instanceof TFolder;
        const canonical = toCanonicalVaultPath(file.path, isFolder);
        if (!isTrackablePath(canonical)) {
          return;
        }
        if (this.echoFilter.consumeDeleteEcho(canonical)) {
          return;
        }
        this.dirtyTracker.markDelete(canonical);
        this._updatePendingStatusBar();
        scheduler.notifyStructuralChange();
      };
      const onRename = (file: TAbstractFile, oldPath: string) => {
        const isFolder = file instanceof TFolder;
        const newCanonical = toCanonicalVaultPath(file.path, isFolder);
        const oldCanonical = toCanonicalVaultPath(oldPath, isFolder);
        if (!isTrackablePath(newCanonical) && !isTrackablePath(oldCanonical)) {
          return;
        }
        if (this.echoFilter.consumeRenameEcho(oldCanonical, newCanonical)) {
          return;
        }
        const stat =
          file instanceof TFile
            ? { mtime: file.stat.mtime, size: file.stat.size }
            : undefined;
        this.dirtyTracker.markRename(oldCanonical, newCanonical, stat);
        this._updatePendingStatusBar();
        scheduler.notifyStructuralChange();
      };
      const onEditorChange = () => {
        const now = Date.now();
        this.lastKeystrokeAtMs = now;
        this.safeWriter?.recordKeystroke(now);
      };
      const onSyncDone = () => {
        if (this.hasPendingSyncOnSave && !this.isSyncing) {
          this.hasPendingSyncOnSave = false;
          void this.syncRun("auto_sync_on_save");
        }
      };

      const vaultRefs: EventRef[] = [
        this.app.vault.on("modify", onModify),
        this.app.vault.on("create", onCreate),
        this.app.vault.on("delete", onDelete),
        this.app.vault.on("rename", onRename),
      ];
      const workspaceRefs: EventRef[] = [
        this.app.workspace.on("editor-change", onEditorChange),
      ];
      const syncRefs: EventRef[] = [];
      const doneRef = this.syncEvent?.on("SYNC_DONE", onSyncDone);
      if (doneRef !== undefined) {
        syncRefs.push(doneRef);
      }
      this.seamlessVaultRefs = vaultRefs;
      this.seamlessWorkspaceRefs = workspaceRefs;
      this.seamlessSyncEventRefs = syncRefs;
      for (const ref of [...vaultRefs, ...workspaceRefs, ...syncRefs]) {
        this.registerEvent(ref);
      }

      const onFocus = () => scheduler.notifyForeground();
      const onVisChange = () => scheduler.notifyVisibilityChange();
      const onOnline = () => scheduler.notifyOnline();
      window.addEventListener("focus", onFocus);
      document.addEventListener("visibilitychange", onVisChange);
      window.addEventListener("online", onOnline);
      this.seamlessDomCleanupFns = [
        () => window.removeEventListener("focus", onFocus),
        () => document.removeEventListener("visibilitychange", onVisChange),
        () => window.removeEventListener("online", onOnline),
      ];

      scheduler.scheduleNextIdleProbe();
    });
  }

  toggleSyncOnSaveIfSet() {
    this._clearSyncOnSaveListeners();

    // Avoid double-triggering when seamless S3 background sync is active
    if (
      this.settings.serviceType === "s3" &&
      this.settings.s3.syncEngineMode === "turbo" &&
      this.settings.s3.seamlessBackgroundSync !== false
    ) {
      return;
    }

    if (
      this.settings.syncOnSaveAfterMilliseconds !== undefined &&
      this.settings.syncOnSaveAfterMilliseconds !== null &&
      this.settings.syncOnSaveAfterMilliseconds > 0
    ) {
      const delayMs = Math.max(this.settings.syncOnSaveAfterMilliseconds, 1000);
      this.debouncedSyncOnSave = debounce(
        async (file?: TAbstractFile, forceSync = false) => {
          await this._checkCurrFileModified("FILE_CHANGES", file, forceSync);
        },
        delayMs
      );

      this.app.workspace.onLayoutReady(() => {
        if (this.debouncedSyncOnSave === undefined) {
          return;
        }
        // listen to sync done
        const doneRef = this.syncEvent?.on("SYNC_DONE", this._syncOnSaveEvent1);
        if (doneRef !== undefined) {
          this.syncOnSaveDoneEventRef = doneRef;
          this.registerEvent(doneRef);
        }

        // listen to vault file changes
        const onModify = (file: TAbstractFile) => {
          this.debouncedSyncOnSave?.(file, false);
        };
        const onStructuralChange = (file: TAbstractFile) => {
          this.debouncedSyncOnSave?.(file, true);
        };

        const refs: EventRef[] = [
          this.app.vault.on("modify", onModify),
          this.app.vault.on("create", onStructuralChange),
          this.app.vault.on("delete", onStructuralChange),
          this.app.vault.on("rename", onStructuralChange),
        ];
        this.syncOnSaveVaultEventRefs = refs;
        for (const ref of refs) {
          this.registerEvent(ref);
        }
      });
    }
  }

  enableMobileStatusBarIfSet() {
    this.app.workspace.onLayoutReady(() => {
      if (Platform.isMobile && this.settings.enableMobileStatusBar) {
        this.appContainerObserver = changeMobileStatusBar("enable");
      }
    });
  }

  enableCheckingFileStat() {
    this.app.workspace.onLayoutReady(() => {
      const t = (x: TransItemType, vars?: any) => {
        return this.i18n.t(x, vars);
      };
      this.registerEvent(
        this.app.workspace.on("file-menu", (menu, file) => {
          if (file instanceof TFolder) {
            // folder not supported yet
            return;
          }

          menu.addItem((item) => {
            item
              .setTitle(t("menu_check_file_stat"))
              .setIcon("file-cog")
              .onClick(async () => {
                const filePath = file.path;
                const { FakeFsLocal } =
                  require("./fsLocal") as typeof import("./fsLocal");
                const fsLocal = new FakeFsLocal(
                  this.app.vault,
                  this.settings.syncConfigDir ?? false,
                  this.settings.syncBookmarks ?? false,
                  this.app.vault.configDir,
                  this.manifest.id,
                  undefined,
                  this.settings.deleteToWhere ?? "system"
                );
                const s = await fsLocal.stat(filePath);
                new Notice(JSON.stringify(s, null, 2), 10000);
              });
          });
        })
      );
    });
  }

  async saveAgreeToUseNewSyncAlgorithm() {
    this.settings.agreeToUseSyncV3 = true;
    await this.saveSettings();
  }

  setCurrSyncMsg(
    t: (x: TransItemType, vars?: any) => string,
    s: SyncTriggerSourceType,
    i: number,
    totalCount: number,
    pathName: string,
    decision: string,
    triggerSource: SyncTriggerSourceType
  ) {
    const L = `${totalCount}`.length;
    const iStr = `${i}`.padStart(L, "0");
    const prefix = getStatusBarShortMsgFromSyncSource(t, s);
    const shortMsg = prefix + `Syncing ${iStr}/${totalCount}`;
    const longMsg =
      prefix +
      `Syncing progress=${iStr}/${totalCount},decision=${decision},path=${pathName},source=${triggerSource}`;
    this.currSyncMsg = longMsg;

    if (this.statusBarElement !== undefined) {
      this.statusBarElement.setText(shortMsg);
      this.statusBarElement.setAttribute("aria-label", longMsg);
    }
  }

  updateLastSyncMsg(
    s: SyncTriggerSourceType | undefined,
    syncStatus: "not_syncing" | "syncing",
    lastSuccessSyncMillis: number | null | undefined,
    lastFailedSyncMillis: number | null | undefined
  ) {
    if (this.statusBarElement === undefined) return;

    if (syncStatus === "not_syncing" && this.dirtyTracker.pendingCount() > 0) {
      this._updatePendingStatusBar();
      return;
    }

    // console.debug(lastSuccessSyncMillis);
    // console.debug(lastFailedSyncMillis);

    const t = (x: TransItemType, vars?: any) => {
      return this.i18n.t(x, vars);
    };

    let lastSyncMsg = t("statusbar_lastsync_never");
    let lastSyncLabelMsg = t("statusbar_lastsync_never_label");

    const inputTs = Math.max(
      lastSuccessSyncMillis ?? -999,
      lastFailedSyncMillis ?? -999
    );
    const isSuccess =
      (lastSuccessSyncMillis ?? -999) >= (lastFailedSyncMillis ?? -999);

    if (syncStatus === "syncing") {
      lastSyncMsg =
        getStatusBarShortMsgFromSyncSource(t, s!) + t("statusbar_syncing");
    } else if (inputTs > 0) {
      let prefix = "";
      if (isSuccess) {
        prefix = t("statusbar_sync_status_prefix_success");
      } else {
        prefix = t("statusbar_sync_status_prefix_failed");
      }

      const deltaTime = Date.now() - inputTs;
      // create human readable time
      const years = Math.floor(deltaTime / 31556952000);
      const months = Math.floor(deltaTime / 2629746000);
      const weeks = Math.floor(deltaTime / 604800000);
      const days = Math.floor(deltaTime / 86400000);
      const hours = Math.floor(deltaTime / 3600000);
      const minutes = Math.floor(deltaTime / 60000);
      const seconds = Math.floor(deltaTime / 1000);
      let timeText = "";
      if (years > 0) {
        timeText = t("statusbar_time_years", { time: years });
      } else if (months > 0) {
        timeText = t("statusbar_time_months", { time: months });
      } else if (weeks > 0) {
        timeText = t("statusbar_time_weeks", { time: weeks });
      } else if (days > 0) {
        timeText = t("statusbar_time_days", { time: days });
      } else if (hours > 0) {
        timeText = t("statusbar_time_hours", { time: hours });
      } else if (minutes > 0) {
        timeText = t("statusbar_time_minutes", { time: minutes });
      } else if (seconds > 30) {
        timeText = t("statusbar_time_lessminute");
      } else {
        timeText = t("statusbar_time_now");
      }
      const dateText = new Date(inputTs).toLocaleTimeString(
        navigator.language,
        {
          weekday: "long",
          year: "numeric",
          month: "long",
          day: "numeric",
        }
      );

      lastSyncMsg = prefix + timeText;
      lastSyncLabelMsg =
        prefix + t("statusbar_lastsync_label", { date: dateText });
    } else {
      // TODO: no idea what happened.
    }

    this.statusBarElement.setText(lastSyncMsg);
    this.statusBarElement.setAttribute("aria-label", lastSyncLabelMsg);
  }

  /**
   * Because data.json contains sensitive information,
   * We usually want to ignore it in the version control.
   * However, if there's already a an ignore file (even empty),
   * we respect the existing configure and not add any modifications.
   * @returns
   */
  async tryToAddIgnoreFile() {
    const pluginConfigDir =
      this.manifest.dir ||
      `${this.app.vault.configDir}/plugins/${this.manifest.dir}`;
    const pluginConfigDirExists =
      await this.app.vault.adapter.exists(pluginConfigDir);
    if (!pluginConfigDirExists) {
      // what happened?
      return;
    }
    const ignoreFile = `${pluginConfigDir}/.gitignore`;
    const ignoreFileExists = await this.app.vault.adapter.exists(ignoreFile);

    const contentText = "data.json\n";

    try {
      if (!ignoreFileExists) {
        // not exists, directly create
        // no need to await
        this.app.vault.adapter.write(ignoreFile, contentText);
      }
    } catch (error) {
      // just skip
    }
  }

  enableAutoClearOutputToDBHistIfSet() {
    const initClearOutputToDBHistAfterMilliseconds = 1000 * 30;

    // init run
    window.setTimeout(() => {
      if (!this.isUnloaded && this.db !== undefined) {
        clearAllLoggerOutputRecords(this.db);
      }
    }, initClearOutputToDBHistAfterMilliseconds);
  }

  enableAutoClearSyncPlanHist() {
    const initClearSyncPlanHistAfterMilliseconds = 1000 * 45;
    const autoClearSyncPlanHistAfterMilliseconds = 1000 * 60 * 5;

    // init run
    window.setTimeout(() => {
      if (!this.isUnloaded && this.db !== undefined) {
        clearExpiredSyncPlanRecords(this.db);
      }
    }, initClearSyncPlanHistAfterMilliseconds);

    // scheduled run
    const intervalID = window.setInterval(() => {
      if (!this.isUnloaded && this.db !== undefined) {
        clearExpiredSyncPlanRecords(this.db);
      }
    }, autoClearSyncPlanHistAfterMilliseconds);
    this.registerInterval(intervalID);
  }
}
