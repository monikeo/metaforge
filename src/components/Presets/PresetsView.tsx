'use client';

import ModalOverlay from '@/components/ModalOverlay';

import React, { useState, useRef } from 'react';
import { BUILT_IN_PRESET_IDS, validatePreset, useMetaForge } from '@/lib/store';
import { localDate } from '@/lib/format';
import { 
  Sliders, 
  Plus, 
  Check, 
  Trash2, 
  Sparkles, 
  ShieldCheck, 
  Globe, 
  Camera, 
  ShoppingBag,
  X,
  Download,
  Upload
} from 'lucide-react';
import { saveAs } from 'file-saver';

export default function PresetsView() {
  const { presets, files, activeFileId, applyPreset, createPreset, deletePreset, addToast, isProcessing } =
    useMetaForge('presets', 'files', 'activeFileId', 'applyPreset', 'createPreset', 'deletePreset', 'addToast', 'isProcessing');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<'active' | 'all'>('all');

  // New preset form state
  const [name, setName] = useState('');
  const [category, setCategory] = useState<'SEO' | 'Photography' | 'E-commerce' | 'Stock' | 'Privacy' | 'Custom'>('Custom');
  const [description, setDescription] = useState('');
  const [artist, setArtist] = useState('');
  const [copyright, setCopyright] = useState('');
  const [keywords, setKeywords] = useState('');
  const [stripGps, setStripGps] = useState(true);
  const [stripSerials, setStripSerials] = useState(false);
  const [filenameTemplate, setFilenameTemplate] = useState('');

  const handleApply = async (presetId: string) => {
    let targets: string[] = [];
    if (selectedTarget === 'active' && activeFileId) {
      targets = [activeFileId];
    } else {
      targets = files.map((f) => f.id);
    }
    await applyPreset(presetId, targets);
  };

  const handleCreatePreset = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;

    const created = createPreset({
      name: name.trim(),
      category,
      description: description.trim() || 'Custom user configuration',
      tags: {
        artist: artist.trim() || undefined,
        copyright: copyright.trim() || undefined,
        keywords: keywords.split(/[,;\n]/).map((k) => k.trim()).filter(Boolean)
      },
      stripGps,
      stripSerials,
      // Only rename files when the user asked for it.
      filenameTemplate: filenameTemplate.trim() || undefined
    });
    if (!created) return;

    setIsModalOpen(false);
    setName('');
    setDescription('');
    setArtist('');
    setCopyright('');
    setKeywords('');
    setFilenameTemplate('');
    addToast({
      type: 'success',
      title: 'Preset Saved',
      description: `Created preset "${name.trim()}".`
    });
  };

  const handleExportPresets = () => {
    const dataStr = JSON.stringify(presets, null, 2);
    const blob = new Blob([dataStr], { type: 'application/json;charset=utf-8' });
    saveAs(blob, `metaforge-presets-${localDate()}.json`);
    addToast({
      type: 'info',
      title: 'Presets Exported',
      description: `Exported ${presets.length} presets to JSON.`
    });
  };

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const parsed = JSON.parse(event.target?.result as string);
        const importedArray = Array.isArray(parsed) ? parsed : [parsed];
        if (importedArray.length > 100) throw new Error('Import up to 100 presets at a time.');
        const validated = importedArray.map(validatePreset);
        const count = validated.filter((preset) => createPreset(preset)).length;
        addToast({
          type: 'success',
          title: 'Presets Imported',
          description: `Successfully imported ${count} preset profile(s).`
        });
      } catch (error) {
        addToast({
          type: 'error',
          title: 'Import Failed',
          description: error instanceof Error ? error.message : 'Invalid JSON presets file format.'
        });
      }
    };
    reader.onerror = () => addToast({ type: 'error', title: 'Import Failed', description: 'Could not read the preset file.' });
    // Reset first so choosing the same file again still triggers a change.
    e.target.value = '';
    if (file.size > 1024 * 1024) { addToast({ type: 'error', title: 'Import Failed', description: 'Preset files must be 1 MB or smaller.' }); return; }
    reader.readAsText(file);
  };

  return (
    <div className="flex-1 flex flex-col gap-5 sm:gap-6 p-3 sm:p-6 max-w-7xl mx-auto w-full pb-safe">
      {/* Hidden file input for presets JSON import */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={handleImportFile}
      />

      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-neutral-800 pb-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-white flex items-center gap-2">
            <Sliders className="w-5 h-5 text-purple-400" />
            Metadata &amp; SEO Presets Manager
          </h1>
          <p className="text-xs text-neutral-400 mt-1">
            Standardize attribution, privacy scrub rules, and SEO keywords across entire photo libraries.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto justify-between sm:justify-end">
          <div role="group" aria-label="Apply presets to" className="flex items-center bg-neutral-900 border border-neutral-800 rounded-xl p-1 text-xs font-semibold">
            <button
              type="button"
              aria-pressed={selectedTarget === 'all'}
              onClick={() => setSelectedTarget('all')}
              className={`px-3 py-1.5 rounded-lg transition touch-target sm:min-h-0 sm:min-w-0 ${
                selectedTarget === 'all' ? 'bg-neutral-800 text-white shadow-xs' : 'text-neutral-400 hover:text-white'
              }`}
            >
              All ({files.length})
            </button>
            <button
              type="button"
              aria-pressed={selectedTarget === 'active'}
              onClick={() => setSelectedTarget('active')}
              className={`px-3 py-1.5 rounded-lg transition touch-target sm:min-h-0 sm:min-w-0 ${
                selectedTarget === 'active' ? 'bg-neutral-800 text-white shadow-xs' : 'text-neutral-400 hover:text-white'
              }`}
            >
              Active Only
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-neutral-850 hover:bg-neutral-800 text-neutral-300 border border-neutral-700/80 transition touch-target sm:min-h-0 sm:min-w-0 cursor-pointer"
              title="Import Presets from JSON"
            >
              <Upload className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Import</span>
            </button>

            <button
              onClick={handleExportPresets}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-neutral-850 hover:bg-neutral-800 text-neutral-300 border border-neutral-700/80 transition touch-target sm:min-h-0 sm:min-w-0 cursor-pointer"
              title="Export All Presets as JSON"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Export</span>
            </button>

            <button
              onClick={() => setIsModalOpen(true)}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-purple-600 hover:bg-purple-550 text-white transition shadow-lg touch-target sm:min-h-0 sm:min-w-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              New Preset
            </button>
          </div>
        </div>
      </div>

      {/* Presets Cards Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {presets.map((preset) => {
          let Icon = Sparkles;
          if (preset.category === 'SEO') Icon = Globe;
          else if (preset.category === 'Photography') Icon = Camera;
          else if (preset.category === 'E-commerce') Icon = ShoppingBag;
          else if (preset.category === 'Privacy') Icon = ShieldCheck;

          return (
            <div
              key={preset.id}
              className="p-4 sm:p-5 rounded-2xl bg-neutral-900 border border-neutral-800 flex flex-col justify-between gap-4 hover:border-neutral-700 transition"
            >
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="p-2 rounded-xl bg-neutral-800 text-purple-400">
                      <Icon className="w-4 h-4" />
                    </div>
                    <span className="text-xs font-mono font-bold text-neutral-400 uppercase tracking-wider">
                      {preset.category}
                    </span>
                  </div>

                  {!BUILT_IN_PRESET_IDS.includes(preset.id) && (
                    <button
                      onClick={() => {
                        deletePreset(preset.id);
                        addToast({ type: 'info', title: 'Preset Deleted', description: `Removed "${preset.name}".` });
                      }}
                      className="p-1.5 rounded-lg text-neutral-500 hover:text-rose-400 touch-target sm:min-h-0 sm:min-w-0"
                      title="Delete preset"
                      aria-label={`Delete preset ${preset.name}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <h3 className="text-sm font-bold text-white mt-1">{preset.name}</h3>
                <p className="text-xs text-neutral-400 leading-relaxed">{preset.description}</p>

                <div className="p-3 rounded-xl bg-neutral-950 border border-neutral-800/80 flex flex-col gap-1 text-[11px] font-mono text-neutral-400 mt-2">
                  {preset.tags.artist && <div>Artist: {preset.tags.artist}</div>}
                  {preset.tags.copyright && <div>Copyright: {preset.tags.copyright}</div>}
                  {preset.tags.keywords?.length ? (
                    <div>Keywords: {preset.tags.keywords.join(', ')}</div>
                  ) : null}
                  {preset.filenameTemplate && <div>Renames to: {preset.filenameTemplate}</div>}
                  <div className="text-neutral-400 pt-1">
                    {preset.stripGps ? '✓ Strips GPS' : '✕ Keeps GPS'} • {preset.stripSerials ? '✓ Strips Serials' : '✕ Keeps Serials'}
                  </div>
                </div>
              </div>

              <button
                onClick={() => handleApply(preset.id)}
                disabled={isProcessing || files.length === 0}
                className="w-full py-2.5 px-3 rounded-xl text-xs font-semibold bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700 hover:border-neutral-600 transition flex items-center justify-center gap-1.5 disabled:opacity-50 touch-target sm:min-h-0 cursor-pointer"
              >
                <Check className="w-3.5 h-3.5 text-purple-400" />
                Apply Preset to {selectedTarget === 'all' ? `All (${files.length})` : 'Active'}
              </button>
            </div>
          );
        })}
      </div>

      {/* Create Preset Modal (Bottom Sheet on mobile, modal on desktop) */}
      {isModalOpen && (
        <ModalOverlay onClose={() => setIsModalOpen(false)} label="Create preset" className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-xs p-0 sm:p-4 animate-fade-in">
          <div className="w-full sm:max-w-lg rounded-t-3xl sm:rounded-2xl bg-neutral-900 border border-neutral-800 shadow-2xl p-5 sm:p-6 text-neutral-100 flex flex-col gap-4 max-h-[92dvh] sm:max-h-[85vh] overflow-y-auto pb-safe sm:pb-6">
            {/* Mobile Pull Handle */}
            <div className="w-12 h-1.5 bg-neutral-700/60 rounded-full mx-auto sm:hidden -mt-1 shrink-0" />

            <div className="flex items-center justify-between border-b border-neutral-800 pb-3">
              <div className="flex items-center gap-2">
                <Sliders className="w-5 h-5 text-purple-400" />
                <h3 className="text-sm font-bold text-white">Create New Metadata Preset</h3>
              </div>
              <button
                aria-label="Close preset editor"
                onClick={() => setIsModalOpen(false)}
                className="p-1.5 text-neutral-400 hover:text-white rounded-lg touch-target sm:min-h-0 sm:min-w-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreatePreset} className="flex flex-col gap-3 text-xs">
              <div className="flex flex-col gap-1">
                <label className="font-semibold text-neutral-300" htmlFor="preset-name">Preset Name</label>
                <input
                  id="preset-name"
                  type="text"
                  required
                  placeholder="e.g. Agency Client Batch Preset"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-white focus:outline-none focus:border-purple-500 min-h-[40px] sm:min-h-0"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="flex flex-col gap-1">
                  <label className="font-semibold text-neutral-300" htmlFor="preset-category">Category</label>
                  <select
                    id="preset-category"
                    value={category}
                    onChange={(e: any) => setCategory(e.target.value)}
                    className="px-3 py-2 bg-neutral-950 border border-neutral-800 rounded-xl text-neutral-200 focus:outline-none min-h-[40px] sm:min-h-0"
                  >
                    <option value="SEO">SEO</option>
                    <option value="Photography">Photography</option>
                    <option value="E-commerce">E-commerce</option>
                    <option value="Stock">Stock</option>
                    <option value="Privacy">Privacy</option>
                    <option value="Custom">Custom</option>
                  </select>
                </div>

                <div className="flex flex-col gap-1">
                  <label className="font-semibold text-neutral-300" htmlFor="preset-artist">Artist / Creator Tag</label>
                  <input
                    id="preset-artist"
                    type="text"
                    placeholder="Studio or Author"
                    value={artist}
                    onChange={(e) => setArtist(e.target.value)}
                    className="px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-white focus:outline-none focus:border-purple-500 min-h-[40px] sm:min-h-0"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <label className="font-semibold text-neutral-300" htmlFor="preset-copyright">Copyright Notice</label>
                <input
                  id="preset-copyright"
                  type="text"
                  placeholder="© 2026 Brand Name. All rights reserved."
                  value={copyright}
                  onChange={(e) => setCopyright(e.target.value)}
                  className="px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-white focus:outline-none focus:border-purple-500 min-h-[40px] sm:min-h-0"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label className="font-semibold text-neutral-300" htmlFor="preset-keywords">Keywords (Comma-separated)</label>
                <input
                  id="preset-keywords"
                  type="text"
                  placeholder="e.g. editorial, portrait, nature, travel"
                  value={keywords}
                  onChange={(e) => setKeywords(e.target.value)}
                  className="px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-white focus:outline-none focus:border-purple-500 min-h-[40px] sm:min-h-0"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label className="font-semibold text-neutral-300" htmlFor="preset-filename-template">Rename Files (optional)</label>
                <input
                  id="preset-filename-template"
                  type="text"
                  placeholder="Leave empty to keep names, or e.g. {title}-{counter}"
                  value={filenameTemplate}
                  onChange={(e) => setFilenameTemplate(e.target.value)}
                  className="px-3.5 py-2.5 bg-neutral-950 border border-neutral-800 rounded-xl text-white font-mono focus:outline-none focus:border-purple-500 min-h-[40px] sm:min-h-0"
                />
                <span className="text-[11px] text-neutral-500">Tokens: {'{title}'}, {'{artist}'}, {'{date}'}, {'{counter}'}</span>
              </div>

              <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3 sm:gap-4 py-1">
                <label className="flex items-center gap-2 cursor-pointer touch-target sm:min-h-0">
                  <input
                    type="checkbox"
                    checked={stripGps}
                    onChange={(e) => setStripGps(e.target.checked)}
                    className="w-4 h-4 rounded bg-neutral-950 border-neutral-800 text-purple-600 focus:ring-0"
                  />
                  <span className="text-neutral-300 text-xs">Strip GPS Coordinates</span>
                </label>

                <label className="flex items-center gap-2 cursor-pointer touch-target sm:min-h-0">
                  <input
                    type="checkbox"
                    checked={stripSerials}
                    onChange={(e) => setStripSerials(e.target.checked)}
                    className="w-4 h-4 rounded bg-neutral-950 border-neutral-800 text-purple-600 focus:ring-0"
                  />
                  <span className="text-neutral-300 text-xs">Strip Camera Serials</span>
                </label>
              </div>

              <div className="flex justify-end items-center gap-2 pt-2 border-t border-neutral-800">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 rounded-xl text-neutral-400 hover:text-white touch-target sm:min-h-0 sm:min-w-0"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl font-bold bg-purple-600 hover:bg-purple-550 text-white shadow-md touch-target sm:min-h-0 sm:min-w-0 cursor-pointer"
                >
                  Save Preset
                </button>
              </div>
            </form>
          </div>
        </ModalOverlay>
      )}
    </div>
  );
}
