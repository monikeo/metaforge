'use client';

import ModalOverlay from '@/components/ModalOverlay';

import React, { useState, useEffect } from 'react';
import { useMetaForge } from '@/lib/store';
import { useUpdates } from '@/lib/updates';
import {
  Search,
  Layers,
  LayoutDashboard,
  GitCompare,
  Sliders,
  Cpu,
  MapPinOff,
  ShieldCheck,
  Download,
  Settings2,
  X,
  Image as ImageIcon,
  FileCode,
  FileSpreadsheet,
  Sparkles,
  ScanEye,
  Eraser,
  FileArchive,
  CircleArrowUp
} from 'lucide-react';

const isDesktop = process.env.NEXT_PUBLIC_DESKTOP === '1';

export default function CommandPalette() {
  const {
    isCommandPaletteOpen, setIsCommandPaletteOpen, files, selectedFileIds, setCurrentView, setActiveFile, stripAllGps,
    batchSanitizeForSocial, exportAllZip, exportAllMetadataJson, exportMetadataCsv, batchGenerateSeo, setIsAiSettingsOpen, aiEnabled, geminiApiKey, batchRemoveAiLabels
  } = useMetaForge('isCommandPaletteOpen', 'setIsCommandPaletteOpen', 'files', 'selectedFileIds', 'setCurrentView', 'setActiveFile', 'stripAllGps',
    'batchSanitizeForSocial', 'exportAllZip', 'exportAllMetadataJson', 'exportMetadataCsv', 'batchGenerateSeo', 'setIsAiSettingsOpen', 'aiEnabled', 'geminiApiKey', 'batchRemoveAiLabels');

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [wasOpen, setWasOpen] = useState(false);
  if (wasOpen !== isCommandPaletteOpen) {
    setWasOpen(isCommandPaletteOpen);
    if (isCommandPaletteOpen) { setQuery(''); setSelectedIndex(0); }
  }

  // Global keydown handler for Cmd+K / Ctrl+K and /
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[aria-modal="true"]') && !isCommandPaletteOpen) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsCommandPaletteOpen(!isCommandPaletteOpen);
      } else if (e.key === '/' && !(e.target as HTMLElement)?.isContentEditable && !['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement)?.tagName)) {
        e.preventDefault();
        setIsCommandPaletteOpen(true);
      } else if (e.key === 'Escape' && isCommandPaletteOpen) {
        setIsCommandPaletteOpen(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isCommandPaletteOpen, setIsCommandPaletteOpen]);

  if (!isCommandPaletteOpen) return null;

  // Static commands
  const commands = [
    {
      id: 'cmd-studio',
      title: 'Workstation Studio',
      category: 'Navigation',
      icon: Layers,
      action: () => setCurrentView('studio')
    },
    {
      id: 'cmd-dashboard',
      title: 'Analytics Dashboard',
      category: 'Navigation',
      icon: LayoutDashboard,
      action: () => setCurrentView('dashboard')
    },
    {
      id: 'cmd-ai-labels',
      title: 'AI Label Remover',
      category: 'Tools',
      icon: ScanEye,
      action: () => setCurrentView('ai-labels')
    },
    {
      id: 'cmd-compare',
      title: 'Side-by-Side Metadata Compare',
      category: 'Tools',
      icon: GitCompare,
      action: () => setCurrentView('compare')
    },
    {
      id: 'cmd-presets',
      title: 'Metadata Presets Manager',
      category: 'Tools',
      icon: Sliders,
      action: () => setCurrentView('presets')
    },
    {
      id: 'cmd-jobs',
      title: 'Batch Processing Queue',
      category: 'Tools',
      icon: Cpu,
      action: () => setCurrentView('jobs')
    },
    {
      id: 'cmd-strip-gps',
      title: 'Batch Action: Strip All GPS Coordinates',
      category: 'Actions',
      icon: MapPinOff,
      action: () => stripAllGps()
    },
    {
      id: 'cmd-sanitize-social',
      title: 'Batch Action: Sanitize for Social Media',
      category: 'Actions',
      icon: ShieldCheck,
      action: () => batchSanitizeForSocial()
    },
    {
      id: 'cmd-remove-ai',
      title: `Batch Action: Remove AI Labels & Metadata from ${selectedFileIds.length ? `${selectedFileIds.length} Selected` : 'All'} Images`,
      category: 'Actions',
      icon: Eraser,
      action: () => { void batchRemoveAiLabels(selectedFileIds.length ? selectedFileIds : undefined); }
    },
    {
      id: 'cmd-clean-zip',
      title: 'Clean a ZIP Archive of AI Labels & Metadata',
      category: 'Tools',
      icon: FileArchive,
      action: () => {
        setCurrentView('ai-labels');
        // Opens the picker while this key press or click still counts as user activation; the page shows the ZIP area either way.
        setTimeout(() => document.querySelector<HTMLInputElement>('input[aria-label="Choose ZIP archives"]')?.click(), 100);
      }
    },
    {
      id: 'cmd-export-zip',
      title: 'Export: Download All Processed as ZIP',
      category: 'Actions',
      icon: Download,
      action: () => exportAllZip()
    },
    {
      id: 'cmd-export-json',
      title: 'Export: Download All Metadata as JSON Catalog',
      category: 'Actions',
      icon: FileCode,
      action: () => exportAllMetadataJson()
    },
    {
      id: 'cmd-export-csv',
      title: 'Export: Download Metadata Spreadsheet (CSV)',
      category: 'Actions',
      icon: FileSpreadsheet,
      action: () => exportMetadataCsv()
    },
    {
      id: 'cmd-ai-batch',
      title: `AI: Generate SEO for ${selectedFileIds.length ? `${selectedFileIds.length} Selected` : 'All'} Images Missing It`,
      category: 'AI',
      icon: Sparkles,
      action: () => aiEnabled && geminiApiKey
        ? void batchGenerateSeo(selectedFileIds.length ? selectedFileIds : files.map((f) => f.id), { save: true, skipComplete: true })
        : setIsAiSettingsOpen(true)
    },
    {
      id: 'cmd-ai-settings',
      title: 'Configure Google Gemini API Key (BYOK)',
      category: 'Settings',
      icon: Settings2,
      action: () => setIsAiSettingsOpen(true)
    },
    ...(isDesktop ? [{
      id: 'cmd-updates',
      title: 'Check for App Updates',
      category: 'Settings',
      icon: CircleArrowUp,
      action: () => useUpdates.getState().openDialog()
    }] : [])
  ];

  // Image search results
  const matchingFiles = files
    .filter((f) => f.name.toLowerCase().includes(query.toLowerCase()) || f.seoData?.title?.toLowerCase().includes(query.toLowerCase()))
    .slice(0, 5)
    .map((f) => ({
      id: `file-${f.id}`,
      title: f.name,
      category: 'Image Files',
      icon: ImageIcon,
      action: () => {
        setActiveFile(f.id);
        setCurrentView('studio');
      }
    }));

  const allFiltered = [
    ...matchingFiles,
    ...commands.filter((c) => c.title.toLowerCase().includes(query.toLowerCase()) || c.category.toLowerCase().includes(query.toLowerCase()))
  ];

  const handleSelect = (idx: number) => {
    const item = allFiltered[idx];
    if (item) {
      item.action();
      setIsCommandPaletteOpen(false);
      setQuery('');
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev + 1) % (allFiltered.length || 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev - 1 + (allFiltered.length || 1)) % (allFiltered.length || 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      handleSelect(selectedIndex);
    }
  };

  return (
    <ModalOverlay onClose={() => setIsCommandPaletteOpen(false)} label="Command menu" className="fixed inset-0 z-50 flex items-start justify-center pt-20 sm:pt-28 bg-black/80 backdrop-blur-xs p-4 animate-fade-in">
      <div 
        className="w-full max-w-xl rounded-2xl bg-neutral-900 border border-neutral-800 shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Search input header */}
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-neutral-800">
          <Search className="w-4 h-4 text-purple-400 shrink-0" />
          <input
            autoFocus
            type="text"
            placeholder="Type a command, tool, or search files..."
            aria-label="Command or file"
            aria-controls="command-results"
            aria-activedescendant={allFiltered[selectedIndex] ? `command-${allFiltered[selectedIndex].id}` : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={handleKeyDown}
            className="flex-1 py-1 bg-transparent text-sm text-white placeholder-neutral-500 focus:outline-none"
          />
          <kbd className="px-2 py-0.5 rounded bg-neutral-800 text-[10px] text-neutral-400 font-mono border border-neutral-700">
            Esc
          </kbd>
          <button
            aria-label="Close command menu"
            onClick={() => setIsCommandPaletteOpen(false)}
            className="p-1 min-w-6 flex items-center justify-center text-neutral-400 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Results list */}
        <div id="command-results" role="listbox" aria-label="Commands" className="max-h-80 overflow-y-auto p-2 flex flex-col gap-1">
          {allFiltered.length > 0 ? (
            allFiltered.map((item, idx) => {
              const Icon = item.icon;
              const isSelected = idx === selectedIndex;
              return (
                <button
                  type="button"
                  key={item.id}
                  id={`command-${item.id}`}
                  role="option"
                  aria-selected={isSelected}
                  ref={isSelected ? (element) => element?.scrollIntoView({ block: 'nearest' }) : undefined}
                  onClick={() => handleSelect(idx)}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  className={`text-left flex items-center justify-between px-3 py-2.5 rounded-xl cursor-pointer text-xs transition ${
                    isSelected
                      ? 'bg-purple-600/20 text-purple-200 border border-purple-500/30'
                      : 'hover:bg-neutral-800/60 text-neutral-300 border border-transparent'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Icon className="w-4 h-4 shrink-0 text-purple-400" />
                    <span className="font-medium truncate">{item.title}</span>
                  </div>
                  <span className="text-[10px] font-mono text-neutral-500 uppercase shrink-0">
                    {item.category}
                  </span>
                </button>
              );
            })
          ) : (
            <div className="p-6 text-center text-xs text-neutral-500">
              No matching commands or images found for &quot;{query}&quot;.
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2 border-t border-neutral-800 bg-neutral-950 flex items-center justify-between text-[11px] text-neutral-500 font-mono">
          <span>Navigate with ↑ ↓ • Select with Enter</span>
          <span>MetaForge Command Engine</span>
        </div>
      </div>
    </ModalOverlay>
  );
}
