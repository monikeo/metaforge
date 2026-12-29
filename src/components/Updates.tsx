'use client';

import React from 'react';
import { useShallow } from 'zustand/react/shallow';
import ModalOverlay from '@/components/ModalOverlay';
import { useUpdates } from '@/lib/updates';
import { CircleArrowUp, Download, ExternalLink, RefreshCw, X } from 'lucide-react';

const isDesktop = process.env.NEXT_PUBLIC_DESKTOP === '1';
const ALL_VERSIONS = 'https://github.com/monikeo/metaforge/releases';

/** The new version with its changes, the button that installs it, and how that goes. */
function Offer({ onLater }: { onLater?: () => void }) {
  const { found, step, progress, install } = useUpdates(useShallow(({ status, step, progress, install }) => ({ found: status?.found, step, progress, install })));
  if (!found) return null;
  const isInstalling = step === 'installing';
  return (
    <div className="flex flex-col gap-3 min-w-0">
      <div className="flex items-start gap-2.5">
        <CircleArrowUp className="w-4 h-4 mt-0.5 shrink-0 text-purple-400" aria-hidden="true" />
        <h3 className="text-sm font-bold text-white">Version {found.version} is available</h3>
      </div>
      {found.notes && (
        <div role="group" aria-label={`Changes in version ${found.version}`} tabIndex={0} className="max-h-40 overflow-y-auto text-xs text-neutral-300 leading-relaxed whitespace-pre-wrap break-words">
          {found.notes}
        </div>
      )}
      <Outcome />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {onLater && !isInstalling && (
          <button type="button" onClick={onLater} className="px-3 py-2 rounded-xl text-xs font-semibold text-neutral-300 hover:text-white hover:bg-neutral-800 transition">
            Later
          </button>
        )}
        <button
          type="button"
          onClick={() => void install()}
          disabled={step !== null}
          className="px-3.5 py-2 rounded-xl text-xs font-bold bg-purple-600 hover:bg-purple-500 disabled:opacity-60 text-white transition flex items-center gap-1.5"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          {isInstalling ? progress === null ? 'Downloading…' : progress < 100 ? `Downloading ${progress}%` : 'Installing…' : 'Update and restart'}
        </button>
      </div>
    </div>
  );
}
function Outcome() {
  const { message, failed } = useUpdates(useShallow(({ message, failed }) => ({ message, failed })));
  return message ? <p role={failed ? 'alert' : 'status'} className={`text-xs leading-relaxed ${failed ? 'text-rose-300' : 'text-emerald-300'}`}>{message}</p> : null;
}

/** Tells about a new version without getting in the way: it hides behind every dialog. Shown by <Toasts>. */
function Notice() {
  const { isShown, putOff } = useUpdates(useShallow(({ status, isDialogOpen, isPutOff, putOff }) => ({ isShown: Boolean(status?.found && status.automatic) && !isDialogOpen && !isPutOff, putOff })));
  if (!isShown) return null;
  return (
    <section aria-label="App update" className="pointer-events-auto p-4 rounded-2xl border border-purple-500/30 bg-neutral-900 shadow-2xl animate-slide-up [body:has([aria-modal=true])_&]:hidden">
      <Offer onLater={putOff} />
    </section>
  );
}

function Dialog() {
  const { status, step, isDialogOpen, closeDialog, check, setAutomatic } = useUpdates(useShallow(({ status, step, isDialogOpen, closeDialog, check, setAutomatic }) => ({ status, step, isDialogOpen, closeDialog, check, setAutomatic })));
  if (!isDialogOpen || !status) return null;
  return (
    <ModalOverlay onClose={closeDialog} label="App updates" className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-xs p-0 sm:p-4 animate-fade-in">
      <div className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl bg-neutral-900 border border-neutral-800 p-5 shadow-2xl flex flex-col gap-4 max-h-[92dvh] overflow-y-auto text-neutral-100">
        <div className="flex items-center justify-between gap-3 border-b border-neutral-800 pb-3">
          <div>
            <h2 className="text-base font-bold text-white">App updates</h2>
            <p className="text-xs text-neutral-400">MetaForge {status.version} is installed</p>
          </div>
          <button type="button" aria-label="Close app updates" onClick={closeDialog} className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800 transition">
            <X className="w-5 h-5" />
          </button>
        </div>

        {status.canUpdate ? (
          <>
            {status.found ? <div className="p-4 rounded-xl border border-purple-500/30 bg-purple-500/5"><Offer /></div> : <Outcome />}
            <label className="flex items-start gap-2 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={status.automatic}
                onChange={(event) => void setAutomatic(event.target.checked)}
                aria-describedby="automatic-updates-help"
                className="mt-0.5 w-4 h-4 accent-purple-500 shrink-0"
              />
              <span className="flex flex-col gap-0.5 min-w-0">
                <span className="font-semibold text-neutral-200">Look for new versions automatically</span>
                <span id="automatic-updates-help" className="text-neutral-400 leading-relaxed">
                  When the app starts, once a day at most. This contacts GitHub, which sees your internet address like any website. Nothing about you or your files is sent, and nothing is installed without your click.
                </span>
              </span>
            </label>
          </>
        ) : (
          <p className="text-xs text-neutral-300 leading-relaxed">This copy cannot update itself, because it did not come from the MetaForge installer. You can download the newest installer from GitHub.</p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-neutral-800 pt-3">
          <a href={ALL_VERSIONS} target="_blank" rel="noreferrer" className="text-xs text-purple-400 hover:text-purple-300 hover:underline flex items-center gap-1 min-h-6">
            All versions on GitHub
            <ExternalLink className="w-3 h-3" aria-hidden="true" />
          </a>
          {status.canUpdate && (
            <button
              type="button"
              onClick={() => void check()}
              disabled={step !== null}
              className="px-3.5 py-2 rounded-xl text-xs font-semibold border border-neutral-700 text-neutral-200 hover:text-white hover:bg-neutral-800 disabled:opacity-60 transition flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${step === 'checking' ? 'animate-spin' : ''}`} aria-hidden="true" />
              {step === 'checking' ? 'Checking…' : 'Check now'}
            </button>
          )}
        </div>
      </div>
    </ModalOverlay>
  );
}

// The web version is always up to date, so its bundle contains none of this.
const Nothing = () => null;
export const UpdateNotice = isDesktop ? Notice : Nothing;
export const UpdateDialog = isDesktop ? Dialog : Nothing;
