'use client';

import { getGpsCoordinates } from '@/lib/privacy-rules';
import { copyText } from '@/lib/clipboard';

import React from 'react';
import { useMetaForge } from '@/lib/store';
import AiLabelSummary from '@/components/AiLabels/AiLabelSummary';
import { 
  ShieldAlert, 
  ShieldCheck, 
  MapPin, 
  Cpu, 
  Laptop, 
  User, 
  Trash2, 
  Sparkles, 
  CheckCircle2,
  ExternalLink,
  Copy,
  Check,
  Compass
} from 'lucide-react';

interface PrivacyAuditorProps {
  fileId: string;
}

export default function PrivacyAuditor({ fileId }: PrivacyAuditorProps) {
  const { files, stripGps, sanitizeForSocial, stripAllMetadata, isProcessing } = useMetaForge('files', 'stripGps', 'sanitizeForSocial', 'stripAllMetadata', 'isProcessing');
  const file = files.find((f) => f.id === fileId);
  const [copiedCoords, setCopiedCoords] = React.useState(false);

  if (!file) return null;

  const report = file.privacyReport;
  const isHighRisk = report.riskLevel === 'HIGH';
  const isClean = report.score === 0 && !report.inspectionWarning;

  const { lat, lon } = getGpsCoordinates(file.rawMetadata);

  return (
    <div className="flex flex-col gap-4 rounded-2xl bg-neutral-900 border border-neutral-800 p-4">
      {report.inspectionWarning && <p role="alert" className="text-xs text-amber-300 leading-relaxed">{report.inspectionWarning}</p>}
      {/* Risk Gauge Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className={`p-2 rounded-xl border ${
            isClean
              ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400'
              : isHighRisk
              ? 'bg-rose-500/10 border-rose-500/20 text-rose-400'
              : 'bg-amber-500/10 border-amber-500/20 text-amber-400'
          }`}>
            {isClean ? <ShieldCheck className="w-5 h-5" /> : <ShieldAlert className="w-5 h-5" />}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-bold text-white">Privacy Risk Auditor</h3>
              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${
                isClean
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                  : isHighRisk
                  ? 'bg-rose-500/20 text-rose-300 border border-rose-500/30'
                  : 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
              }`}>
                {report.riskLevel} THREAT
              </span>
            </div>
            <p className="text-[11px] text-neutral-400">
              {isClean
                ? 'Zero location or hardware identifiers detected'
                : `${report.issues.length} sensitive metadata vector(s) detected`}
            </p>
          </div>
        </div>

        {/* Threat Score Pill */}
        <div className="text-right">
          <span className="text-xs font-mono text-neutral-400">Threat Index</span>
          <div className={`text-xl font-bold font-mono ${
            isClean ? 'text-emerald-400' : isHighRisk ? 'text-rose-400' : 'text-amber-400'
          }`}>
            {report.score} / 100
          </div>
        </div>
      </div>

      {/* Score Progress Bar */}
      <div className="w-full bg-neutral-950 h-2 rounded-full overflow-hidden border border-neutral-800">
        <div
          className={`h-full transition-all duration-500 ${
            isClean ? 'bg-emerald-500' : isHighRisk ? 'bg-rose-500' : 'bg-amber-500'
          }`}
          style={{ width: `${Math.max(report.score, isClean ? 100 : 5)}%` }}
        />
      </div>

      {/* AI labels and provenance */}
      <AiLabelSummary file={file} />

      {/* Issues List */}
      <div className="flex flex-col gap-2">
        {report.issues.map((issue) => {
          let Icon = ShieldAlert;
          if (issue.category === 'GPS') Icon = MapPin;
          else if (issue.category === 'DEVICE') Icon = Cpu;
          else if (issue.category === 'SOFTWARE') Icon = Laptop;
          else if (issue.category === 'PERSONAL') Icon = User;

          return (
            <div
              key={issue.id}
              className={`flex items-start gap-3 p-3 rounded-xl border text-xs ${
                issue.severity === 'HIGH'
                  ? 'bg-rose-950/20 border-rose-500/20 text-rose-200'
                  : issue.severity === 'MEDIUM'
                  ? 'bg-amber-950/20 border-amber-500/20 text-amber-200'
                  : 'bg-neutral-950/50 border-neutral-800 text-neutral-300'
              }`}
            >
              <div className="mt-0.5 shrink-0">
                <Icon className={`w-4 h-4 ${
                  issue.severity === 'HIGH'
                    ? 'text-rose-400'
                    : issue.severity === 'MEDIUM'
                    ? 'text-amber-400'
                    : 'text-neutral-400'
                }`} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="font-semibold text-white truncate">{issue.title}</span>
                  <span className="text-[10px] font-mono opacity-60 uppercase">{issue.severity}</span>
                </div>
                <p className="text-[11px] opacity-80 mt-0.5 leading-snug">{issue.description}</p>
                <div className="mt-1 font-mono text-[10px] px-2 py-0.5 rounded bg-black/40 inline-block text-neutral-300 truncate max-w-full">
                  {issue.tagKey}: {String(issue.value)}
                </div>
              </div>
            </div>
          );
        })}

        {isClean && (
          <div className="flex items-center gap-2 p-3 rounded-xl bg-emerald-950/20 border border-emerald-500/20 text-emerald-300 text-xs">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>This image is clean of physical coordinates and serial number fingerprints.</span>
          </div>
        )}

        {report.hasGps && lat !== undefined && lon !== undefined && (
          <div className="flex flex-col gap-2 p-3 rounded-xl bg-rose-950/30 border border-rose-500/20 text-xs">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <MapPin className="w-4 h-4 text-rose-400 shrink-0" />
                <div>
                  <span className="font-bold text-rose-200">Exact GPS Coordinates: </span>
                  <span className="font-mono text-rose-300 font-semibold">{lat.toFixed(6)}, {lon.toFixed(6)}</span>
                </div>
              </div>

              <button
                onClick={async () => {
                  if (!(await copyText(`${lat.toFixed(6)}, ${lon.toFixed(6)}`))) return;
                  setCopiedCoords(true);
                  setTimeout(() => setCopiedCoords(false), 1800);
                }}
                className="flex items-center gap-1.5 px-2.5 py-1 min-h-8 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-200 text-[11px] font-mono transition self-start sm:self-auto cursor-pointer"
                title="Copy coordinates"
              >
                {copiedCoords ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    <span className="text-emerald-400">Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3 text-neutral-400" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-1 border-t border-rose-500/10 text-[11px]">
              <a
                href={`https://www.google.com/maps/search/?api=1&query=${lat},${lon}`}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1 min-h-6 text-purple-400 hover:text-purple-300 hover:underline font-semibold"
              >
                <span>Google Maps</span>
                <ExternalLink className="w-3 h-3" />
              </a>
              <span aria-hidden="true" className="text-neutral-500">•</span>
              <a
                href={`https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1 min-h-6 text-purple-400 hover:text-purple-300 hover:underline font-semibold"
              >
                <Compass className="w-3 h-3" />
                <span>OpenStreetMap</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>
        )}
      </div>

      {/* Action Buttons */}
      <div className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-neutral-800">
        {report.hasGps && (
          <button
            onClick={() => stripGps(file.id)}
            disabled={isProcessing}
            className="flex-1 py-2.5 px-3 rounded-xl text-xs font-semibold bg-rose-600/20 hover:bg-rose-600/30 text-rose-300 border border-rose-500/30 transition flex items-center justify-center gap-1.5 touch-target cursor-pointer active:scale-95"
          >
            <MapPin className="w-3.5 h-3.5" />
            Strip GPS Only
          </button>
        )}

        <button
          onClick={() => sanitizeForSocial(file.id)}
          disabled={isProcessing}
          className="flex-1 py-2.5 px-3 rounded-xl text-xs font-semibold bg-purple-600/20 hover:bg-purple-600/30 text-purple-300 border border-purple-500/30 transition flex items-center justify-center gap-1.5 touch-target cursor-pointer active:scale-95"
        >
          <Sparkles className="w-3.5 h-3.5" />
          Sanitize for Social Media
        </button>

        <button
          onClick={() => stripAllMetadata(file.id)}
          disabled={isProcessing}
          className="py-2.5 px-3 rounded-xl text-xs font-semibold bg-neutral-800 hover:bg-neutral-700 text-neutral-300 border border-neutral-700 transition flex items-center justify-center gap-1.5 touch-target cursor-pointer active:scale-95"
        >
          <Trash2 className="w-3.5 h-3.5 text-neutral-400" />
          Strip All Metadata
        </button>
      </div>
    </div>
  );
}
