import React, { useEffect, useState } from 'react';
import {
  Inbox,
  Calendar,
  CheckCircle2,
  Clock,
  ExternalLink,
  Eye,
  X,
} from 'lucide-react';
import { collection, doc, getDocs, updateDoc } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { useAuth } from '../../contexts/AuthContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import {
  DISPOSITION_ACTION_META,
  INCOMING_URGENCY_META,
  type IncomingLetterDocument,
} from '../../domains/legal/incomingLetterTypes';
import { applyIncomingLetterFollowUp } from '../../domains/legal/incomingLetterUtils';

/**
 * Compact, zero-clutter Disposition Inbox Widget for Waka Kurikulum, Bendahara, Guru, & TU.
 * Renders NOTHING (`null`) when the user has 0 active dispositions from Kepala Sekolah!
 */
export default function IncomingDispositionInboxWidget() {
  const { profile } = useAuth();
  const { activeTenant } = useTenant();
  const tenantId = activeTenant?.id || 'default';

  const [items, setItems] = useState<IncomingLetterDocument[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [viewing, setViewing] = useState<IncomingLetterDocument | null>(null);

  const loadMyDispositions = async () => {
    if (!profile?.uid) return;
    try {
      const snap = await getDocs(collection(db, 'incoming_letters')).catch(() => null);
      if (!snap) return;
      const activeForMe = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as any) } as IncomingLetterDocument))
        .filter((l) => {
          if (tenantId && tenantId !== 'default' && l.tenantId && l.tenantId !== tenantId) {
            return false;
          }
          if (!Array.isArray(l.disposedToUids) || !l.disposedToUids.includes(profile.uid)) {
            return false;
          }
          const myFu = (l.followUps || []).find((f) => f.uid === profile.uid);
          return !myFu || myFu.status !== 'DONE';
        })
        .sort((a, b) => Number(b.disposition?.disposedAt || b.updatedAt || 0) - Number(a.disposition?.disposedAt || a.updatedAt || 0));
      setItems(activeForMe);
    } catch {
      // silent fallback
    }
  };

  useEffect(() => {
    void loadMyDispositions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile?.uid, tenantId]);

  if (!profile?.uid || items.length === 0) return null;

  const handleUpdate = async (
    letter: IncomingLetterDocument,
    nextStatus: 'IN_PROGRESS' | 'DONE'
  ) => {
    const note =
      nextStatus === 'DONE'
        ? window.prompt('Catatan singkat tindak lanjut selesai (opsional):', '') ?? undefined
        : 'Sedang diproses';
    if (nextStatus === 'DONE' && note === undefined) return;

    setBusyId(letter.id);
    try {
      const updated = applyIncomingLetterFollowUp({
        letter,
        actorUid: profile.uid,
        actorName: profile.name || profile.email || 'PTK',
        nextRecipientStatus: nextStatus,
        note,
      });
      await updateDoc(doc(db, 'incoming_letters', letter.id), {
        followUps: updated.followUps,
        status: updated.status,
        updatedAt: Date.now(),
      });
      await loadMyDispositions();
    } catch (err) {
      console.error('[IncomingDispositionInboxWidget] Update failed:', err);
      alert('Gagal memperbarui status disposisi.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-blue-200 shadow-xs overflow-hidden">
      <div className="px-5 py-3.5 bg-blue-50/70 border-b border-blue-100 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Inbox className="w-4 h-4 text-blue-700 shrink-0" />
          <h3 className="font-bold text-sm text-blue-950">
            Disposisi Surat Masuk dari Kepala Sekolah ({items.length})
          </h3>
        </div>
        <span className="text-[11px] font-medium text-blue-800">
          Menunggu tindak lanjut Anda
        </span>
      </div>

      <div className="divide-y divide-slate-100">
        {items.map((item) => {
          const urgMeta = INCOMING_URGENCY_META[item.urgency] || INCOMING_URGENCY_META.BIASA;
          const myFu = (item.followUps || []).find((f) => f.uid === profile.uid);
          const isInProgress = myFu?.status === 'IN_PROGRESS';
          const deadline = item.disposition?.deadlineDate || item.deadlineDate;

          return (
            <div
              key={item.id}
              className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
            >
              <div className="space-y-1 min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[10px] font-bold px-2 py-0.5 rounded bg-slate-900 text-white">
                    {item.agendaNumber}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${urgMeta.badgeClass}`}
                  >
                    {urgMeta.label}
                  </span>
                  {item.disposition?.actions?.map((a) => (
                    <span
                      key={a}
                      className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-50 text-blue-800 border border-blue-200"
                    >
                      {DISPOSITION_ACTION_META[a]?.label || a}
                    </span>
                  ))}
                  {deadline && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-700">
                      <Calendar className="w-3 h-3" /> Tenggat: {deadline}
                    </span>
                  )}
                </div>

                <div className="font-bold text-sm text-slate-900">{item.subject}</div>
                <div className="text-xs text-slate-600">
                  Asal: <strong>{item.sender}</strong> • No: <span className="font-mono">{item.originalNumber}</span>
                </div>
                {item.disposition?.note && (
                  <p className="text-xs text-blue-950 bg-blue-50/50 border border-blue-100 rounded-lg px-3 py-1.5">
                    <strong>Arahan KS:</strong> {item.disposition.note}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {item.fileUrl && (
                  item.storageMode === 'external_link' ? (
                    <a
                      href={item.fileUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold"
                    >
                      <ExternalLink className="w-3.5 h-3.5" /> Buka Lampiran
                    </a>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setViewing(item)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold"
                    >
                      <Eye className="w-3.5 h-3.5" /> Lihat Surat
                    </button>
                  )
                )}

                {!isInProgress && (
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => void handleUpdate(item, 'IN_PROGRESS')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-800 text-xs font-bold disabled:opacity-50"
                  >
                    <Clock className="w-3.5 h-3.5" /> Mulai Proses
                  </button>
                )}

                <button
                  type="button"
                  disabled={busyId === item.id}
                  onClick={() => void handleUpdate(item, 'DONE')}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-50"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" /> Tandai Selesai
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {viewing && viewing.fileUrl && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/75 p-4"
          onClick={() => setViewing(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
              <div className="font-bold text-sm text-slate-900 truncate">
                {viewing.agendaNumber} — {viewing.subject}
              </div>
              <button
                type="button"
                onClick={() => setViewing(null)}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-auto bg-slate-100 p-4 flex items-center justify-center">
              {viewing.fileMimeType === 'application/pdf' ||
              /\.pdf(\?|$)/i.test(viewing.fileUrl) ? (
                <iframe
                  src={viewing.fileUrl}
                  title={viewing.subject}
                  className="w-full h-[74vh] rounded-lg border border-slate-200 bg-white"
                />
              ) : (
                <img
                  src={viewing.fileUrl}
                  alt={viewing.subject}
                  className="max-w-full max-h-[74vh] object-contain rounded-lg bg-white"
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
