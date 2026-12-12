import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Blocks, Download, PackageCheck, Trash2 } from "lucide-react";
import type { EntropyExtension } from "../types/electron";

export default function ExtensionsPanel() {
  const [extensions, setExtensions] = useState<EntropyExtension[]>([]);
  const [selected, setSelected] = useState<EntropyExtension | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmUninstall, setConfirmUninstall] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try { setExtensions(await window.entropy.listExtensions()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not load installed extensions"); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  const install = async () => {
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const installed = await window.entropy.installExtension();
      if (!installed) return;
      await refresh();
      setNotice(`${installed.name} installed.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not install extension");
    } finally { setLoading(false); }
  };

  const uninstall = async () => {
    if (!selected) return;
    setLoading(true);
    setError(null);
    try {
      await window.entropy.uninstallExtension(selected.id);
      setNotice(`${selected.name} uninstalled.`);
      setSelected(null);
      setConfirmUninstall(false);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not uninstall extension");
    } finally { setLoading(false); }
  };

  return <aside className="extensions-pane">
    <div className="pane-heading"><span>EXTENSIONS</span><div><button title="Install from folder" disabled={loading} onClick={() => void install()}><Download /></button></div></div>
    {error && <div className="settings-error" role="alert">{error}</div>}
    {notice && <div className="settings-notice" role="status">{notice}</div>}
    {selected ? <div className="extension-details">
      <button className="extension-back" onClick={() => { setSelected(null); setConfirmUninstall(false); }}><ArrowLeft /> Back to extensions</button>
      <div className="extension-detail-icon"><Blocks /></div><h2>{selected.name}</h2><p className="extension-meta">{selected.publisher} · v{selected.version}</p><p className="extension-description">{selected.description || "No description provided."}</p>
      <div className="extension-id">{selected.id}</div>
      <div className="extension-safety">Entropy extension manifests are stored locally. Extension code and scripts are not executed by this foundation.</div>
      {confirmUninstall ? <div className="extension-confirm"><span>Uninstall {selected.name}?</span><button disabled={loading} onClick={() => void uninstall()}>Confirm</button><button onClick={() => setConfirmUninstall(false)}>Cancel</button></div> : <button className="extension-uninstall" disabled={loading} onClick={() => setConfirmUninstall(true)}><Trash2 /> Uninstall</button>}
    </div> : <>
      <div className="extension-install-callout"><div><strong>Install Entropy extension</strong><p>Select a local extension folder containing <code>entropy.extension.json</code>.</p></div><button disabled={loading} onClick={() => void install()}><Download /> Install</button></div>
      <div className="extension-list-heading">INSTALLED <span>{extensions.length}</span></div>
      {loading && extensions.length === 0 ? <div className="extensions-empty">Loading extensions…</div> : extensions.length === 0 ? <div className="extensions-empty"><Blocks /><p>No extensions installed.</p><small>Entropy extensions use a local manifest format.</small></div> : <div className="extension-list">{extensions.map((extension) => <button className="extension-card" key={extension.id} onClick={() => setSelected(extension)}>
        <span className="extension-card-icon"><PackageCheck /></span><span className="extension-card-copy"><strong>{extension.name}</strong><small>{extension.publisher} · v{extension.version}</small><span>{extension.description || "No description provided."}</span></span>
      </button>)}</div>}
    </>}
    <details className="extension-format"><summary>Extension manifest format</summary><pre>{`{
  "id": "publisher.extension-name",
  "name": "Extension name",
  "version": "1.0.0",
  "publisher": "Publisher",
  "description": "What this extension provides"
}`}</pre></details>
  </aside>;
}
