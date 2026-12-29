import Mustache from "mustache";

import { LANGS as LANGS_PRO } from "../pro/src/langs";
import { LANGS as LANGS_BASIC } from "./langs";

function getObsidianLocale(): string | undefined {
  try {
    const obs = require("obsidian") as typeof import("obsidian");
    return obs?.moment?.locale?.();
  } catch {
    return undefined;
  }
}

export type LangType = keyof typeof LANGS_BASIC;
export type LangTypeAndAuto = LangType | "auto";
export type TransItemType =
  | keyof (typeof LANGS_BASIC)["en"]
  | keyof (typeof LANGS_PRO)["en"];

const LANG_KEYS: Record<string, true> = {
  en: true,
  zh_cn: true,
  zh_tw: true,
};

export class I18n {
  lang: LangTypeAndAuto;
  readonly saveSettingFunc: (tolang: LangTypeAndAuto) => Promise<void>;
  constructor(
    lang: LangTypeAndAuto,
    saveSettingFunc: (tolang: LangTypeAndAuto) => Promise<void>
  ) {
    this.lang = lang;
    this.saveSettingFunc = saveSettingFunc;
  }
  async changeTo(anotherLang: LangTypeAndAuto) {
    this.lang = anotherLang;
    await this.saveSettingFunc(anotherLang);
  }

  _resolveLang(): LangType {
    if (this.lang === "auto") {
      const locale = getObsidianLocale()?.replace("-", "_");
      if (locale && locale in LANG_KEYS) {
        return locale as LangType;
      }
      return "en";
    }
    if (this.lang in LANG_KEYS) {
      return this.lang;
    }
    return "en";
  }

  _get(key: TransItemType): string {
    const realLang = this._resolveLang();
    const proDict = LANGS_PRO[realLang] as Record<string, string> | undefined;
    const basicDict = LANGS_BASIC[realLang] as
      | Record<string, string>
      | undefined;
    const proEn = LANGS_PRO.en as Record<string, string>;
    const basicEn = LANGS_BASIC.en as Record<string, string>;

    return (
      proDict?.[key] || basicDict?.[key] || proEn[key] || basicEn[key] || key
    );
  }

  t(key: TransItemType, vars?: Record<string, string>) {
    if (vars === undefined) {
      return this._get(key);
    }
    return Mustache.render(this._get(key), vars);
  }
}
