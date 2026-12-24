import type { EntropySettings } from "../types/electron";
import type { ReactNode } from "react";
import { RotateCcw, Settings2 } from "lucide-react";

const DEFAULT_SETTINGS: EntropySettings = {
  theme: "dark", editorFontSize: 14, editorFontFamily: "Cascadia Code", tabSize: 2,
  wordWrap: false, minimap: false, autoSave: "off", autoSaveDelay: 1000, terminalFontSize: 13, aiChangeApproval: "ask", aiCommandApproval: "ask",
};

export default function SettingsPanel({ settings, onUpdate }: {
  settings: EntropySettings;
  onUpdate(partial: Partial<EntropySettings>): void;
}) {
  return <aside className="settings-pane">
    <div className="pane-heading"><span>SETTINGS</span><div><button title="Reset settings" onClick={() => onUpdate(DEFAULT_SETTINGS)}><RotateCcw /></button></div></div>
    <div className="settings-group"><h3>Appearance</h3>
      <SettingRow label="Color theme" description="Choose the workbench theme."><select value={settings.theme} onChange={(event) => onUpdate({ theme: event.target.value as EntropySettings["theme"] })}><option value="dark">Dark</option><option value="light">Light</option></select></SettingRow>
    </div>
    <div className="settings-group"><h3>Editor</h3>
      <SettingRow label="Font size"><select value={settings.editorFontSize} onChange={(event) => onUpdate({ editorFontSize: Number(event.target.value) })}>{[12, 13, 14, 15, 16, 18, 20, 24, 28].map((size) => <option key={size} value={size}>{size}px</option>)}</select></SettingRow>
      <SettingRow label="Font family"><select value={settings.editorFontFamily} onChange={(event) => onUpdate({ editorFontFamily: event.target.value as EntropySettings["editorFontFamily"] })}>{["Cascadia Code", "Consolas", "Fira Code", "JetBrains Mono", "Monaco"].map((family) => <option key={family}>{family}</option>)}</select></SettingRow>
      <SettingRow label="Tab size"><select value={settings.tabSize} onChange={(event) => onUpdate({ tabSize: Number(event.target.value) as EntropySettings["tabSize"] })}><option value={2}>2 spaces</option><option value={4}>4 spaces</option><option value={8}>8 spaces</option></select></SettingRow>
      <SettingRow label="Word wrap"><Toggle checked={settings.wordWrap} onChange={(value) => onUpdate({ wordWrap: value })} /></SettingRow>
      <SettingRow label="Minimap"><Toggle checked={settings.minimap} onChange={(value) => onUpdate({ minimap: value })} /></SettingRow>
      <SettingRow label="Auto save" description="Save changes automatically."><select value={settings.autoSave} onChange={(event) => onUpdate({ autoSave: event.target.value as EntropySettings["autoSave"] })}><option value="off">Off</option><option value="afterDelay">After delay</option><option value="onFocusChange">When editor loses focus</option><option value="onWindowChange">When app loses focus</option></select></SettingRow>
      {settings.autoSave === "afterDelay" && <SettingRow label="Save delay"><select value={settings.autoSaveDelay} onChange={(event) => onUpdate({ autoSaveDelay: Number(event.target.value) as EntropySettings["autoSaveDelay"] })}><option value={500}>0.5 seconds</option><option value={1000}>1 second</option><option value={2000}>2 seconds</option><option value={5000}>5 seconds</option></select></SettingRow>}
    </div>
    <div className="settings-group"><h3>AI file changes</h3>
      <SettingRow label="Approval mode" description="AI file changes are reviewed before they reach disk unless auto-approve is selected."><select value={settings.aiChangeApproval} onChange={(event) => onUpdate({ aiChangeApproval: event.target.value as EntropySettings["aiChangeApproval"] })}><option value="ask">Ask every time</option><option value="review">Review all</option><option value="auto">Auto-approve</option></select></SettingRow>
    </div>
    <div className="settings-group"><h3>AI commands</h3>
      <SettingRow label="Approval mode" description="Commands require approval by default. Auto mode currently runs only the exact read-only pwd command without prompting."><select value={settings.aiCommandApproval} onChange={(event) => onUpdate({ aiCommandApproval: event.target.value as EntropySettings["aiCommandApproval"] })}><option value="ask">Ask every time</option><option value="review">Review after AI task</option><option value="auto">Auto-approve safe checks</option></select></SettingRow>
    </div>
    <div className="settings-group"><h3>Terminal</h3>
      <SettingRow label="Font size"><select value={settings.terminalFontSize} onChange={(event) => onUpdate({ terminalFontSize: Number(event.target.value) })}>{[10, 11, 12, 13, 14, 16, 18, 20, 22, 24].map((size) => <option key={size} value={size}>{size}px</option>)}</select></SettingRow>
    </div>
    <p className="settings-footnote"><Settings2 /> Settings are saved automatically on this device.</p>
  </aside>;
}

function SettingRow({ label, description, children }: { label: string; description?: string; children: ReactNode }) {
  return <label className="setting-row"><span><strong>{label}</strong>{description && <small>{description}</small>}</span>{children}</label>;
}

function Toggle({ checked, onChange }: { checked: boolean; onChange(value: boolean): void }) {
  return <button type="button" role="switch" aria-checked={checked} className={`settings-toggle ${checked ? "checked" : ""}`} onClick={() => onChange(!checked)}><span /></button>;
}
