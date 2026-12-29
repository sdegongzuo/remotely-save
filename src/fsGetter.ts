import type { RemotelySavePluginSettings } from "./baseTypes";
import type { FakeFs } from "./fsAll";

declare const __REMOTELY_SAVE_S3_ONLY__: boolean | undefined;

/**
 * Lazily load only the configured cloud backend SDK so startup never
 * evaluates unused providers (Box, Azure, WebDAV, Dropbox, etc.).
 * When built with REMOTELY_SAVE_S3_ONLY=1, esbuild dead-code-eliminates
 * all non-S3 provider modules completely from the bundle.
 */
export function getClient(
  settings: RemotelySavePluginSettings,
  vaultName: string,
  saveUpdatedConfigFunc: () => Promise<any>
): FakeFs {
  if (settings.serviceType === "s3") {
    const { FakeFsS3 } = require("./fsS3") as typeof import("./fsS3");
    return new FakeFsS3(settings.s3);
  }

  if (
    typeof __REMOTELY_SAVE_S3_ONLY__ !== "undefined" &&
    __REMOTELY_SAVE_S3_ONLY__
  ) {
    throw Error(
      `This S3-only build does not include serviceType=${settings.serviceType}`
    );
  }

  switch (settings.serviceType) {
    case "webdav": {
      const { FakeFsWebdav } =
        require("./fsWebdav") as typeof import("./fsWebdav");
      return new FakeFsWebdav(
        settings.webdav,
        vaultName,
        saveUpdatedConfigFunc
      );
    }
    case "dropbox": {
      const { FakeFsDropbox } =
        require("./fsDropbox") as typeof import("./fsDropbox");
      return new FakeFsDropbox(
        settings.dropbox,
        vaultName,
        saveUpdatedConfigFunc
      );
    }
    case "onedrive": {
      const { FakeFsOnedrive } =
        require("./fsOnedrive") as typeof import("./fsOnedrive");
      return new FakeFsOnedrive(
        settings.onedrive,
        vaultName,
        saveUpdatedConfigFunc
      );
    }
    case "onedrivefull": {
      const { FakeFsOnedriveFull } =
        require("../pro/src/fsOnedriveFull") as typeof import("../pro/src/fsOnedriveFull");
      return new FakeFsOnedriveFull(
        settings.onedrivefull,
        vaultName,
        saveUpdatedConfigFunc
      );
    }
    case "webdis": {
      const { FakeFsWebdis } =
        require("./fsWebdis") as typeof import("./fsWebdis");
      return new FakeFsWebdis(
        settings.webdis,
        vaultName,
        saveUpdatedConfigFunc
      );
    }
    case "googledrive": {
      const { FakeFsGoogleDrive } =
        require("../pro/src/fsGoogleDrive") as typeof import("../pro/src/fsGoogleDrive");
      return new FakeFsGoogleDrive(
        settings.googledrive,
        vaultName,
        saveUpdatedConfigFunc
      );
    }
    case "box": {
      const { FakeFsBox } =
        require("../pro/src/fsBox") as typeof import("../pro/src/fsBox");
      return new FakeFsBox(settings.box, vaultName, saveUpdatedConfigFunc);
    }
    case "pcloud": {
      const { FakeFsPCloud } =
        require("../pro/src/fsPCloud") as typeof import("../pro/src/fsPCloud");
      return new FakeFsPCloud(
        settings.pcloud,
        vaultName,
        saveUpdatedConfigFunc
      );
    }
    case "yandexdisk": {
      const { FakeFsYandexDisk } =
        require("../pro/src/fsYandexDisk") as typeof import("../pro/src/fsYandexDisk");
      return new FakeFsYandexDisk(
        settings.yandexdisk,
        vaultName,
        saveUpdatedConfigFunc
      );
    }
    case "koofr": {
      const { FakeFsKoofr } =
        require("../pro/src/fsKoofr") as typeof import("../pro/src/fsKoofr");
      return new FakeFsKoofr(settings.koofr, vaultName, saveUpdatedConfigFunc);
    }
    case "azureblobstorage": {
      const { FakeFsAzureBlobStorage } =
        require("../pro/src/fsAzureBlobStorage") as typeof import("../pro/src/fsAzureBlobStorage");
      return new FakeFsAzureBlobStorage(settings.azureblobstorage, vaultName);
    }
    default:
      throw Error(`cannot init client for serviceType=${settings.serviceType}`);
  }
}
