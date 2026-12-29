import { type App, PluginSettingTab } from "obsidian";
import type RemotelySavePlugin from "./main";

/**
 * Lightweight settings tab shell so Obsidian startup never evaluates
 * the 3,000-line settings panel or Pro settings/qrcode modules until
 * the user actually opens the plugin's settings pane.
 */
export class RemotelySaveSettingTab extends PluginSettingTab {
  readonly plugin: RemotelySavePlugin;

  constructor(app: App, plugin: RemotelySavePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { renderRemotelySaveSettings } = require("./settings") as {
      renderRemotelySaveSettings: (tab: RemotelySaveSettingTab) => void;
    };
    renderRemotelySaveSettings(this);
  }

  hide(): void {
    const { containerEl } = this;
    containerEl.empty();
    super.hide();
  }
}
