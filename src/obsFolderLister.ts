import type { ListedFiles, Vault } from "obsidian";
import type { Entity } from "./baseTypes";
import { isSpecialFolderNameToSkip, statFix, walkBreadthFirst } from "./misc";

const isPluginDirItself = (x: string, pluginId: string) => {
  return (
    x === pluginId ||
    x === `${pluginId}/` ||
    x.endsWith(`/${pluginId}`) ||
    x.endsWith(`/${pluginId}/`)
  );
};

const isLikelyPluginSubFiles = (x: string) => {
  const reqFiles = [
    "data.json",
    "main.js",
    "manifest.json",
    ".gitignore",
    "styles.css",
  ];
  for (const iterator of reqFiles) {
    if (x === iterator || x.endsWith(`/${iterator}`)) {
      return true;
    }
  }
  return false;
};

export const listFilesInObsFolder = async (
  configDir: string,
  vault: Vault,
  pluginId: string,
  bookmarksOnly: boolean
): Promise<Entity[]> => {
  const CONCURRENCY = 10;

  let contents = await walkBreadthFirst<Entity>(
    [configDir],
    CONCURRENCY,
    async (x) => {
      const statRes = await statFix(vault, x);

      if (statRes === undefined || statRes === null) {
        throw Error("something goes wrong while listing hidden folder");
      }
      const isFolder = statRes.type === "folder";
      let children: ListedFiles | undefined = undefined;
      if (isFolder) {
        children = await vault.adapter.list(x);
      }

      if (
        !isFolder &&
        (statRes.mtime === undefined ||
          statRes.mtime === null ||
          statRes.mtime === 0)
      ) {
        throw Error(
          `File in Obsidian ${configDir} has last modified time 0: ${x}, don't know how to deal with it.`
        );
      }

      const itself: Entity = {
        key: isFolder ? `${x}/` : x, // local always unencrypted
        keyRaw: isFolder ? `${x}/` : x,
        mtimeCli: statRes.mtime,
        mtimeSvr: statRes.mtime,
        size: statRes.size, // local always unencrypted
        sizeRaw: statRes.size,
      };

      const nextItems: string[] = [];
      const isInsideSelfPlugin = isPluginDirItself(itself.key!, pluginId);
      if (children !== undefined) {
        for (const iter2 of children.folders) {
          if (
            isSpecialFolderNameToSkip(iter2, ["workspace", "workspace.json"])
          ) {
            continue;
          }
          if (isInsideSelfPlugin && !isLikelyPluginSubFiles(iter2)) {
            continue;
          }
          nextItems.push(iter2);
        }
        for (const iter2 of children.files) {
          if (
            isSpecialFolderNameToSkip(iter2, ["workspace", "workspace.json"])
          ) {
            continue;
          }
          if (isInsideSelfPlugin && !isLikelyPluginSubFiles(iter2)) {
            continue;
          }
          nextItems.push(iter2);
        }
      }

      return {
        results: [itself],
        nextItems,
      };
    },
    bookmarksOnly ? 1 : undefined
  );

  if (bookmarksOnly) {
    contents = contents.filter(
      (e) =>
        e.key === `${configDir}/` || e.key === `${configDir}/bookmarks.json`
    );
  }

  return contents;
};
