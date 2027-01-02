import React, { useState, useEffect, useCallback } from 'react';
import { compareClassName, comparePersonName, sortClassNames } from '../../lib/sortUtils';
import { collection, getDocs } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { useTenant } from '../../foundation/tenant/TenantContext';
import {
  getClasses,
  getMasterCurriculumConfig,
  getCurriculumConfig,
} from '../../domains/academic/services';
import { getBillingEventsResult, getApprovedPaymentsResult } from '../../domains/finance/services';
import { Download } from 'lucide-react';

const ALL_CLASSES_VALUE = '__ALL__';

export default function LaporanTunggakanPanel() {
  const { activeTenant } = useTenant();
  const tenantId = activeTenant?.id || '';

  const [classOptions, setClassOptions] = useState<string[]>([]);
  const [selectedClass, setSelectedClass] = useState('');
  const [allActiveStudents, setAllActiveStudents] = useState<any[]>([]);
  const [students, setStudents] = useState<any[]>([]);
  const [events, setEvents] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);

  const matchTenant = useCallback(
    (item: any) => !tenantId || tenantId === 'default' || !item?.tenantId || item.tenantId === tenantId,
    [tenantId]
  );

  const fetchClassesAndEvents = useCallback(async () => {
    try {
      const [masterRes, fallbackMasterRes, legacyClassesRes, usersSnap, eventRes] = await Promise.all([
        getMasterCurriculumConfig().catch(() => null),
        getCurriculumConfig('master').catch(() => null),
        getClasses().catch(() => null),
        getDocs(collection(db, 'users')).catch(() => null),
        getBillingEventsResult().catch(() => null),
      ]);

      const classSet = new Set<string>();

      const addClassNames = (raw: any) => {
        if (!Array.isArray(raw)) return;
        for (const c of raw) {
          const name = typeof c === 'string' ? c.trim() : String(c?.name || '').trim();
          if (name) classSet.add(name);
        }
      };

      if (masterRes?.isSuccess && masterRes.getValue()?.classes) {
        addClassNames(masterRes.getValue()!.classes);
      }
      if (fallbackMasterRes?.isSuccess && fallbackMasterRes.getValue()?.classes) {
        addClassNames(fallbackMasterRes.getValue()!.classes);
      }
      if (legacyClassesRes?.isSuccess) {
        addClassNames(legacyClassesRes.getValue().filter(matchTenant));
      }

      const activeStudents: any[] = [];
      if (usersSnap) {
        usersSnap.docs.forEach((d) => {
          const u = { id: d.id, ...(d.data() as any) };
          if (!matchTenant(u)) return;
          if (u.role === 'student' && u.status !== 'graduated' && u.status !== 'inactive') {
            activeStudents.push(u);
            const cls = String(u.className || '').trim();
            if (cls) classSet.add(cls);
          }
        });
      }
      activeStudents.sort(
        (a, b) => compareClassName(a.className, b.className, 'asc') || comparePersonName(a.name, b.name, 'asc')
      );
      setAllActiveStudents(activeStudents);

      const sortedClasses = sortClassNames(Array.from(classSet));
      setClassOptions(sortedClasses);

      if (eventRes?.isSuccess) {
        setEvents(eventRes.getValue().filter(matchTenant));
      }
    } catch (error) {
      console.error(error);
    }
  }, [matchTenant]);

  useEffect(() => {
    fetchClassesAndEvents();
  }, [fetchClassesAndEvents]);

  const handleFilter = async () => {
    if (!selectedClass) return;
    setLoading(true);
    setHasSearched(true);
    try {
      const normSelected = selectedClass.trim().toLowerCase();
      const filteredStudents =
        selectedClass === ALL_CLASSES_VALUE
          ? allActiveStudents
          : allActiveStudents.filter((s) => {
              const sName = String(s.className || '').trim().toLowerCase();
              const sId = String(s.classId || '').trim().toLowerCase();
              return sName === normSelected || sId === normSelected;
            });
      setStudents(filteredStudents);

      const paymentRes = await getApprovedPaymentsResult();
      if (paymentRes.isSuccess) {
        setPayments(paymentRes.getValue().filter(matchTenant));
      } else {
        setPayments([]);
      }
    } catch (error) {
      console.error(error);
    } finally {
      setLoading(false);
    }
  };

  const calculateTunggakan = (student: any) => {
    const stuIds = new Set([student.id, student.uid].filter(Boolean).map(String));
    const stuClassNorm = String(student.className || student.classId || '').trim().toLowerCase();

    const applicableEvents = events.filter((ev) => {
      if (ev.targetType === 'all') return true;
      if (ev.targetType === 'class') {
        const targetNorm = String(ev.targetValue || '').trim().toLowerCase();
        return Boolean(targetNorm) && targetNorm === stuClassNorm;
      }
      if (ev.targetType === 'student') {
        return stuIds.has(String(ev.targetValue || ''));
      }
      return false;
    });

    let totalTagihan = 0;
    let totalDibayar = 0;
    const rincian: { title: string; sisa: number; detail?: string }[] = [];

    applicableEvents.forEach((ev) => {
      const evAmount = Number(ev.amount) || 0;
      const matchedPayments = payments.filter(
        (p) =>
          stuIds.has(String(p.studentId || '')) &&
          (p.billingEventId === ev.id || p.billingId === ev.id)
      );

      if (ev.billingType === 'monthly') {
        const fullYearAmount = evAmount * 12;
        totalTagihan += fullYearAmount;

        const paidMonthsCount = matchedPayments.reduce((sum, p) => {
          if (Array.isArray(p.months) && p.months.length > 0) return sum + p.months.length;
          if (p.month) return sum + 1;
          return sum + (evAmount > 0 ? Math.max(1, Math.round((Number(p.amount) || 0) / evAmount)) : 0);
        }, 0);

        const clampedMonths = Math.min(12, paidMonthsCount);
        const dibayar = clampedMonths * evAmount;
        totalDibayar += dibayar;

        const sisa = Math.max(0, fullYearAmount - dibayar);
        if (sisa > 0) {
          rincian.push({ title: ev.title, sisa, detail: `(${12 - clampedMonths} Bulan)` });
        }
      } else {
        totalTagihan += evAmount;
        const dibayar = matchedPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
        totalDibayar += Math.min(evAmount, dibayar);

        const sisa = Math.max(0, evAmount - dibayar);
        if (sisa > 0) {
          rincian.push({ title: ev.title, sisa });
        }
      }
    });

    return { total: Math.max(0, totalTagihan - totalDibayar), rincian };
  };

  const handleExportCSV = () => {
    if (students.length === 0) return;
    const header = 'NISN,Nama Siswa,Kelas,Total Tunggakan (Rp),Rincian Tunggakan\n';
    const rows = students
      .map((s) => {
        const tunggakan = calculateTunggakan(s);
        const rincianStr = tunggakan.rincian
          .map((r) => `${r.title}${r.detail ? ' ' + r.detail : ''}: ${r.sisa}`)
          .join('; ');
        return `"${s.nisn || ''}","${s.name || ''}","${s.className || ''}","${tunggakan.total}","${rincianStr}"`;
      })
      .join('\n');

    const csvContent = 'data:text/csv;charset=utf-8,' + header + rows;
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    const classLabel = selectedClass === ALL_CLASSES_VALUE ? 'Semua_Kelas' : selectedClass || 'Kelas';
    link.setAttribute('download', `Laporan_Tunggakan_${classLabel}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="space-y-6">
      <div className="bg-gray-50 p-4 rounded-xl border border-gray-200 flex flex-col md:flex-row items-center gap-4">
        <div className="flex-1 w-full">
          <label className="block text-sm font-medium text-gray-700 mb-1">Filter Kelas</label>
          <select
            value={selectedClass}
            onChange={(e) => setSelectedClass(e.target.value)}
            className="w-full p-2 border border-gray-300 rounded-md bg-white focus:ring-teal-500"
          >
            <option value="">-- Pilih Kelas --</option>
            {classOptions.length > 0 && (
              <option value={ALL_CLASSES_VALUE}>Semua Kelas ({allActiveStudents.length} Siswa)</option>
            )}
            {classOptions.map((cls) => (
              <option key={cls} value={cls}>
                Kelas {cls}
              </option>
            ))}
          </select>
        </div>
        <div className="flex gap-2 w-full md:w-auto self-end">
          <button
            type="button"
            onClick={handleFilter}
            disabled={!selectedClass || loading}
            className="flex-1 md:flex-none bg-teal-600 text-white px-6 py-2 rounded-lg font-medium hover:bg-teal-700 disabled:opacity-50"
          >
            {loading ? 'Memuat...' : 'Tampilkan'}
          </button>
          <button
            type="button"
            onClick={handleExportCSV}
            disabled={students.length === 0}
            className="flex-1 md:flex-none bg-gray-800 text-white px-4 py-2 rounded-lg font-medium hover:bg-gray-900 disabled:opacity-50 flex items-center justify-center"
          >
            <Download className="w-4 h-4 mr-2" /> Ekspor CSV
          </button>
        </div>
      </div>

      {hasSearched && !loading && students.length === 0 && (
        <div className="bg-white rounded-xl border border-dashed border-gray-200 py-10 text-center text-sm text-gray-500">
          Tidak ada siswa aktif yang ditemukan pada pilihan kelas ini.
        </div>
      )}

      {students.length > 0 && (
        <div className="overflow-x-auto bg-white rounded-xl shadow-sm border border-gray-100">
          <table className="w-full text-left">
            <thead className="bg-gray-50 border-b border-gray-100">
              <tr>
                <th className="px-6 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider">Siswa</th>
                <th className="px-6 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider">Total Tunggakan</th>
                <th className="px-6 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider">Rincian</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 text-sm">
              {students.map((student) => {
                const tunggakan = calculateTunggakan(student);
                return (
                  <tr key={student.id} className="hover:bg-gray-50">
                    <td className="px-6 py-4">
                      <div className="font-bold text-gray-900">{student.name}</div>
                      <div className="text-xs text-gray-500">
                        {student.className ? `Kelas ${student.className} · ` : ''}NISN: {student.nisn || '-'}
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      {tunggakan.total > 0 ? (
                        <span className="font-bold text-red-600">
                          Rp {tunggakan.total.toLocaleString('id-ID')}
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-2 py-1 bg-green-100 text-green-800 text-xs rounded-full font-medium">
                          Lunas Semua
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-4 text-xs text-gray-600">
                      {tunggakan.rincian.length > 0 ? (
                        <ul className="list-disc pl-4 space-y-1">
                          {tunggakan.rincian.map((r, i) => (
                            <li key={i}>
                              {r.title} {r.detail}:{' '}
                              <span className="font-semibold text-gray-900">
                                Rp {r.sisa.toLocaleString('id-ID')}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <span className="text-gray-400 italic">Tidak ada tunggakan</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
