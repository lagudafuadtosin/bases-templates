import { App, FuzzySuggestModal, Notice, Plugin, PluginSettingTab, QueryController, Setting, TFile, moment, parseYaml, requireApiVersion, type FileManager, type SettingDefinitionItem } from "obsidian";
import { appendBody, fillPlaceholders, findRule, mergeProps, splitFrontmatter, type Rule } from "./template";

// Bases Templates: the New button in a base makes the note from a template chosen for that base, or for
// one view in it. Notes made any other way are left alone.

interface Settings {
  rules: Rule[];
  // Where the template picker looks first. Empty means every note in the vault.
  folder: string;
}

const DEFAULTS: Settings = { rules: [], folder: "Templates" };

interface TemplaterApi {
  write_template_to_file(template: TFile, file: TFile): Promise<void>;
}

type FrontmatterProcessor = (frontmatter: Record<string, unknown>, file?: TFile) => void;

interface BasesNewItemMenu {
  app: App;
  query?: { file?: TFile };
  viewConfig?: { name?: string };
  queryController?: { viewName?: string; viewContainerEl?: HTMLElement };
  open: (this: BasesNewItemMenu, name?: string, processFrontmatter?: FrontmatterProcessor) => Promise<void>;
}

interface BasesController extends QueryController {
  newItemMenu?: BasesNewItemMenu;
}

export default class BasesTemplatesPlugin extends Plugin {
  settings: Settings = DEFAULTS;

  async onload() {
    await this.loadSettings();
    this.addSettingTab(new BasesTemplatesTab(this.app, this));
    this.installCreationHook();

    this.addCommand({
      id: "choose-template-for-view",
      name: "Choose the template for this base view",
      checkCallback: (checking) => {
        const here = this.currentBase();
        if (!here) return false;
        if (!checking) new TemplatePicker(this, here.base, here.view).open();
        return true;
      },
    });
  }

  // The base open in the active tab, and which of its views is showing.
  currentBase(): { base: string; view: string } | null {
    const leaf = this.app.workspace.getMostRecentLeaf();
    if (!leaf || leaf.view.getViewType() !== "bases") return null;
    const state = leaf.getViewState().state as { file?: string; viewName?: string } | undefined;
    return state?.file ? { base: state.file, view: state.viewName ?? "" } : null;
  }

  private getNewItemMenu(): BasesNewItemMenu | undefined {
    for (const leaf of this.app.workspace.getLeavesOfType("bases")) {
      const { controller } = leaf.view as { controller?: BasesController };
      if (controller?.newItemMenu) return controller.newItemMenu;
    }

    // An embed can be the only open base. A detached controller lets us find the shared menu
    // prototype without opening a tab or waiting for a view to render.
    const { internalPlugins } = this.app as unknown as {
      internalPlugins?: { plugins: { bases?: { instance?: unknown } } };
    };
    const bases = internalPlugins?.plugins.bases?.instance;
    if (!bases || typeof QueryController !== "function") return;
    const Controller = QueryController as unknown as new (
      app: App, plugin: unknown, container: HTMLElement, currentFile: null,
    ) => BasesController;
    const controller = new Controller(this.app, bases, createDiv(), null);
    try {
      controller.load();
      return controller.newItemMenu;
    } finally {
      controller.unload();
    }
  }

  private installCreationHook() {
    const menu = this.getNewItemMenu();
    if (!menu) return;
    const prototype = Object.getPrototypeOf(menu) as BasesNewItemMenu;
    const nativeOpen = prototype.open;
    if (typeof nativeOpen !== "function") return;

    const getProcessingFile = requireApiVersion("1.15.1") ? undefined : this.trackFrontmatterFile();
    const { app, settings } = this;
    const applyRule = this.applyRule.bind(this);
    let active = true;
    const open: BasesNewItemMenu["open"] = async function (this: BasesNewItemMenu, name, processFrontmatter) {
      const base = this.query?.file;
      const view = this.viewConfig?.name ?? this.queryController?.viewName ?? "";
      const splitGroups = this.queryController?.viewContainerEl?.querySelector(".split-groups");
      const rule = active && this.app === app && base?.extension === "base" && !splitGroups
        ? findRule(settings.rules, base.path, view)
        : null;
      if (!rule) return nativeOpen.call(this, name, processFrontmatter);

      // The native callback gives us the file for this particular New action. Apply the template
      // after Obsidian commits the defaults it derives from the base, view and group.
      let file: TFile | undefined;
      await nativeOpen.call(this, name, (frontmatter, createdFile) => {
        file = createdFile ?? getProcessingFile?.();
        processFrontmatter?.(frontmatter, createdFile);
      });
      if (active && file?.extension === "md") await applyRule(rule, file);
    };
    prototype.open = open;
    this.register(() => {
      active = false;
      if (prototype.open === open) prototype.open = nativeOpen;
    });
  }

  private trackFrontmatterFile(): () => TFile | undefined {
    // Older Bases versions pass only frontmatter to the callback. Associate it with the file
    // while Obsidian runs that callback synchronously, including on mobile.
    const manager = this.app.fileManager;
    const descriptor = Object.getOwnPropertyDescriptor(manager, "processFrontMatter");
    const nativeProcess = manager.processFrontMatter.bind(manager);
    let processingFile: TFile | undefined;
    const process: FileManager["processFrontMatter"] = (file, callback, options) =>
      nativeProcess(file, (frontmatter: Record<string, unknown>) => {
        const previous = processingFile;
        processingFile = file;
        try {
          callback(frontmatter);
        } finally {
          processingFile = previous;
        }
      }, options);
    manager.processFrontMatter = process;
    this.register(() => {
      if (manager.processFrontMatter !== process) return;
      if (descriptor) Object.defineProperty(manager, "processFrontMatter", descriptor);
      else Reflect.deleteProperty(manager, "processFrontMatter");
    });
    return () => processingFile;
  }

  private async applyRule(rule: Rule, file: TFile) {
    const template = this.app.vault.getFileByPath(rule.template);
    if (!template) {
      new Notice(`Bases Templates: the template ${rule.template} was not found.`);
      return;
    }
    try {
      await this.apply(template, file);
    } catch (err) {
      new Notice(`Bases Templates could not fill in ${file.basename}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async apply(template: TFile, file: TFile) {
    const text = await this.app.vault.read(template);
    // Templater syntax goes to Templater when it is installed; the base's own values are put back after.
    const plugins = (this.app as unknown as { plugins: { getPlugin(id: string): unknown } }).plugins;
    const templater = (plugins.getPlugin("templater-obsidian") as { templater?: TemplaterApi } | null)?.templater;
    if (text.includes("<%") && templater?.write_template_to_file) {
      const before = splitFrontmatter(await this.app.vault.read(file)).yaml;
      const kept = before ? (parseYaml(before) as Record<string, unknown>) ?? {} : {};
      await templater.write_template_to_file(template, file);
      await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
        Object.assign(fm, mergeProps(kept, fm));
      });
      return;
    }
    // Typed here so the check holds where moment's own types are not installed
    const now = moment as unknown as () => { format(fmt: string): string };
    const filled = fillPlaceholders(text, file.basename, (fmt) => now().format(fmt));
    const { yaml, body } = splitFrontmatter(filled);
    if (yaml) {
      const props = (parseYaml(yaml) as Record<string, unknown> | null) ?? {};
      await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
        Object.assign(fm, mergeProps(fm, props));
      });
    }
    if (body.trim()) await this.app.vault.process(file, (data) => appendBody(data, body));
  }

  async setRule(base: string, view: string, template: string) {
    const rules = this.settings.rules.filter((r) => !(r.base === base && r.view === view));
    if (template) rules.push({ base, view, template });
    this.settings.rules = rules;
    await this.saveSettings();
  }

  async loadSettings() {
    const saved = ((await this.loadData()) ?? {}) as Partial<Settings>;
    this.settings = {
      rules: Array.isArray(saved.rules) ? saved.rules.filter((r) => r && typeof r.base === "string" && typeof r.template === "string").map((r) => ({ base: r.base, view: typeof r.view === "string" ? r.view : "", template: r.template })) : [],
      folder: typeof saved.folder === "string" ? saved.folder : DEFAULTS.folder,
    };
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // Notes to offer as templates: those in the templates folder, or every note if that folder is empty or missing.
  templateFiles(): TFile[] {
    const all = this.app.vault.getMarkdownFiles();
    const folder = this.settings.folder.replace(/\/+$/, "");
    const inFolder = folder ? all.filter((f) => f.path.startsWith(folder + "/")) : [];
    return (inFolder.length ? inFolder : all).sort((a, b) => a.path.localeCompare(b.path));
  }
}

// Picks a template for the base view that is open, from the command palette.
class TemplatePicker extends FuzzySuggestModal<TFile | null> {
  constructor(private plugin: BasesTemplatesPlugin, private base: string, private view: string) {
    super(plugin.app);
    this.setPlaceholder(`Template for New in ${view ? `the "${view}" view of ` : ""}${base}`);
  }

  getItems(): (TFile | null)[] {
    return [null, ...this.plugin.templateFiles()];
  }

  getItemText(item: TFile | null): string {
    return item ? item.path : "No template (a blank note, as before)";
  }

  onChooseItem(item: TFile | null): void {
    void this.plugin.setRule(this.base, this.view, item?.path ?? "").then(() => {
      new Notice(item ? `New in this view now uses ${item.basename}.` : "New in this view makes a blank note again.");
    });
  }
}

class BasesTemplatesTab extends PluginSettingTab {
  constructor(app: App, private plugin: BasesTemplatesPlugin) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const plugin = this.plugin;
    const bases = () => this.app.vault.getFiles().filter((f) => f.extension === "base").map((f) => f.path).sort();
    const templates = () => plugin.templateFiles().map((f) => f.path);

    return [
      {
        name: "Templates folder",
        desc: "The template lists show the notes in this folder. Leave it empty to show every note.",
        control: { type: "folder", key: "folder" },
      },
      {
        type: "list",
        heading: "Template for each base",
        emptyState: "Each line picks the template a base uses when you press its button for a new note. Leave the view empty for every view in that base, and a line for one view wins over that. Quickest way: open the base and run the command to choose the template for this base view.",
        items: plugin.settings.rules.map((rule) => ({
          name: `Template for ${rule.base}`,
          render: (setting: Setting) => {
            // The dropdowns say which base, view and template, so no label
            setting.infoEl.remove();
            setting.addDropdown((d) => {
              for (const b of new Set([rule.base, ...bases()])) if (b) d.addOption(b, b);
              d.setValue(rule.base).onChange(async (v) => { rule.base = v; await plugin.saveSettings(); });
            });
            setting.addText((t) => t.setPlaceholder("Every view").setValue(rule.view).onChange(async (v) => {
              rule.view = v.trim();
              await plugin.saveSettings();
            }));
            setting.addDropdown((d) => {
              for (const p of new Set([rule.template, ...templates()])) if (p) d.addOption(p, p);
              d.setValue(rule.template).onChange(async (v) => { rule.template = v; await plugin.saveSettings(); });
            });
          },
        })),
        onDelete: (i) => {
          plugin.settings.rules.splice(i, 1);
          void plugin.saveSettings().then(() => this.update());
        },
        addItem: {
          name: "Add a line",
          action: () => {
            const b = bases(), t = templates();
            if (!b.length || !t.length) {
              new Notice("Add a base and a template note to your vault first.");
              return;
            }
            plugin.settings.rules.push({ base: b[0], view: "", template: t[0] });
            void plugin.saveSettings().then(() => this.update());
          },
        },
      },
    ];
  }
}
