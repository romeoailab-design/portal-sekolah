import React, { useState, useEffect, useMemo } from 'react';
import { applicantService } from '../../../domains/admission/services/ApplicantService';
import { Applicant, ApplicantStatus } from '../../../domains/admission/entities/Applicant';
import { admissionWaveService } from '../../../domains/admission/services/AdmissionWaveService';
import { AdmissionWave } from '../../../domains/admission/entities/AdmissionWave';
import { admissionConversionService } from '../../../domains/admission/services/AdmissionConversionService';
import { getMasterCurriculumConfig } from '../../../domains/academic/services';
import { Search, Eye, Filter, ChevronLeft, ChevronRight, ArrowUpDown, Download, UserCheck, Loader2 } from 'lucide-react';
import ApplicantDetailModal from './ApplicantDetailModal';
import { useTenant } from '../../../foundation/tenant/TenantContext';
import { PermissionGuard } from '../../../components/PermissionGuard';
import {
  comparePersonName,
  compareTextId,
  compareTimestamp,
  sortClassNames,
} from '../../../lib/sortUtils';
import { TableSortControl, type TableSortOption } from '../../../components/shared/TableSortControl';

type ApplicantSortPreset = 'newest' | 'oldest' | 'name_asc' | 'name_desc' | 'school_asc';
const APPLICANT_SORT_OPTIONS: readonly TableSortOption<ApplicantSortPreset>[] = [
  { value: 'newest', label: 'Terbaru' },
  { value: 'oldest', label: 'Terlama' },
  { value: 'name_asc', label: 'Nama A → Z' },
  { value: 'name_desc', label: 'Nama Z → A' },
  { value: 'school_asc', label: 'Asal Sekolah A → Z' },
];

export default function ApplicantListTab() {
  const { activeTenant } = useTenant();
  const [applicants, setApplicants] = useState<Applicant[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [waveFilter, setWaveFilter] = useState('');
  const [waves, setWaves] = useState<AdmissionWave[]>([]);
  const [selectedApplicantId, setSelectedApplicantId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [availableClasses, setAvailableClasses] = useState<string[]>([]);
  const [bulkClassName, setBulkClassName] = useState('');
  const [bulkConverting, setBulkConverting] = useState(false);
  const [bulkFeedback, setBulkFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  
  // Sorting
  const [sortField, setSortField] = useState<'createdAt' | 'fullName' | 'registrationNumber'>('createdAt');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');
  
  // Pagination
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  const fetchData = async () => {
    if (!activeTenant?.id) return;
    setLoading(true);
    const [appRes, waveRes, currRes] = await Promise.all([
      applicantService.getAllByTenantResult(activeTenant.id),
      admissionWaveService.getAllByTenantResult(activeTenant.id),
      getMasterCurriculumConfig().catch(() => null),
    ]);
    if (appRes.isSuccess) setApplicants(appRes.getValue()!);
    if (waveRes.isSuccess) setWaves(waveRes.getValue()!);
    if (currRes && currRes.isSuccess && Array.isArray(currRes.getValue()?.classes)) {
      setAvailableClasses(sortClassNames(currRes.getValue()!.classes!));
    }
    setLoading(false);
  };

  const isEligibleForBulkConvert = (a: Applicant) =>
    Boolean(a.id) &&
    !a.convertedStudentUid &&
    (a.status === ApplicantStatus.SELECTED || a.status === ApplicantStatus.ENROLLED);

  const handleBulkConvert = async () => {
    if (!activeTenant?.id || selectedIds.length === 0) return;
    const classMsg = bulkClassName ? ` dan ditempatkan ke kelas ${bulkClassName}` : '';
    if (
      !window.confirm(
        `Tarik ${selectedIds.length} pendaftar terpilih menjadi Data Siswa Aktif${classMsg}? (Pendaftar berstatus Lulus akan otomatis dikonfirmasi daftar ulangnya.)`
      )
    ) {
      return;
    }
    setBulkConverting(true);
    setBulkFeedback(null);
    const res = await admissionConversionService.convertApplicantsToStudents(activeTenant.id, selectedIds, {
      className: bulkClassName,
      autoCompleteReRegistration: true,
    });
    setBulkConverting(false);
    if (res.isFailure) {
      setBulkFeedback({ type: 'error', text: res.getError() || 'Gagal menarik data siswa.' });
    } else {
      const val = res.getValue()!;
      setBulkFeedback({
        type: 'success',
        text: `Berhasil menarik ${val.convertedCount} pendaftar menjadi Siswa Aktif${val.skippedCount ? `, ${val.skippedCount} dilewati (sudah aktif)` : ''}${val.failedCount ? `, ${val.failedCount} gagal` : ''}.`,
      });
      setSelectedIds([]);
      await fetchData();
    }
  };

  useEffect(() => {
    if (activeTenant?.id) fetchData();
  }, [activeTenant?.id]);

  const handleExportCsv = () => {
    if (filteredAndSorted.length === 0) return;
    const headers = [
      'No Registrasi',
      'Nama Lengkap',
      'No HP',
      'Asal Sekolah',
      'Orang Tua/Wali',
      'Jenis Kelamin',
      'Jalur',
      'Status',
      'KK',
      'KTP',
      'Tanggal Daftar',
    ];
    const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = filteredAndSorted.map((a) =>
      [
        a.registrationNumber || '',
        a.fullName,
        a.phone,
        a.schoolOrigin || '',
        a.parentName || '',
        a.gender || '',
        a.applicantType || '',
        a.status,
        a.kkUrl ? 'Ada' : 'Belum',
        a.ktpUrl ? 'Ada' : 'Belum',
        new Date(a.createdAt).toLocaleDateString('id-ID'),
      ]
        .map(esc)
        .join(',')
    );
    const csv = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ppdb-pendaftar-${activeTenant?.id || 'sekolah'}-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const [sortPreset, setSortPreset] = useState<ApplicantSortPreset>('newest');

  const handleSort = (field: 'createdAt' | 'fullName' | 'registrationNumber') => {
    if (sortField === field) {
      const nextDir = sortDirection === 'asc' ? 'desc' : 'asc';
      setSortDirection(nextDir);
      if (field === 'fullName') setSortPreset(nextDir === 'asc' ? 'name_asc' : 'name_desc');
      else if (field === 'createdAt') setSortPreset(nextDir === 'desc' ? 'newest' : 'oldest');
    } else {
      const nextDir = field === 'fullName' ? 'asc' : 'desc';
      setSortField(field);
      setSortDirection(nextDir);
      if (field === 'fullName') setSortPreset('name_asc');
      else if (field === 'createdAt') setSortPreset('newest');
    }
  };

  const handlePresetSortChange = (preset: ApplicantSortPreset) => {
    setSortPreset(preset);
    if (preset === 'newest') {
      setSortField('createdAt');
      setSortDirection('desc');
    } else if (preset === 'oldest') {
      setSortField('createdAt');
      setSortDirection('asc');
    } else if (preset === 'name_asc') {
      setSortField('fullName');
      setSortDirection('asc');
    } else if (preset === 'name_desc') {
      setSortField('fullName');
      setSortDirection('desc');
    }
    setCurrentPage(1);
  };

  const filteredAndSorted = useMemo(() => {
    let result = applicants.filter(a => {
      if (statusFilter && a.status !== statusFilter) return false;
      if (waveFilter && a.waveId !== waveFilter) return false;
      if (search && !a.fullName.toLowerCase().includes(search.toLowerCase()) && !a.registrationNumber?.toLowerCase().includes(search.toLowerCase())) return false;
      return true;
    });

    result = [...result].sort((a, b) => {
      if (sortPreset === 'school_asc') {
        const schCmp = compareTextId(a.schoolOrigin, b.schoolOrigin, 'asc');
        return schCmp !== 0 ? schCmp : comparePersonName(a.fullName, b.fullName, 'asc');
      }
      if (sortField === 'createdAt') {
        return compareTimestamp(a.createdAt, b.createdAt, sortDirection);
      }
      if (sortField === 'fullName') {
        return comparePersonName(a.fullName, b.fullName, sortDirection);
      }
      return compareTextId(a.registrationNumber, b.registrationNumber, sortDirection);
    });

    return result;
  }, [applicants, search, statusFilter, waveFilter, sortField, sortDirection, sortPreset]);

  // Pagination logic
  const totalPages = Math.ceil(filteredAndSorted.length / itemsPerPage);
  const paginatedData = filteredAndSorted.slice(
    (currentPage - 1) * itemsPerPage,
    currentPage * itemsPerPage
  );

  useEffect(() => {
    setCurrentPage(1);
  }, [search, statusFilter, waveFilter]);

  const getWaveName = (waveId: string) => {
    return waves.find(w => w.id === waveId)?.name || 'Unknown Wave';
  };

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
      <div className="p-6 border-b border-gray-100 bg-gray-50/50">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          <div className="relative w-full md:w-72">
            <Search className="w-5 h-5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              placeholder="Cari nama / no registrasi..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all"
            />
          </div>
          <div className="flex flex-col sm:flex-row flex-wrap items-center gap-2 w-full md:w-auto">
            <TableSortControl
              value={sortPreset}
              onChange={handlePresetSortChange}
              options={APPLICANT_SORT_OPTIONS}
            />
            <div className="flex items-center w-full sm:w-auto bg-white border border-gray-300 rounded-lg overflow-hidden focus-within:ring-2 focus-within:ring-blue-500">
              <div className="pl-3 py-2 bg-gray-50 border-r border-gray-200">
                <Filter className="w-4 h-4 text-gray-500" />
              </div>
              <select
                value={waveFilter}
                onChange={(e) => setWaveFilter(e.target.value)}
                className="w-full sm:w-40 p-2 outline-none text-sm bg-transparent"
              >
                <option value="">Semua Gelombang</option>
                {waves.map(w => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            </div>
            
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="w-full sm:w-48 p-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-sm bg-white"
            >
              <option value="">Semua Status</option>
              {Object.values(ApplicantStatus).map(status => (
                <option key={status} value={status}>{status.replace('_', ' ')}</option>
              ))}
            </select>

            <button
              type="button"
              onClick={handleExportCsv}
              disabled={filteredAndSorted.length === 0}
              className="w-full sm:w-auto px-3.5 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 rounded-lg text-sm font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              <Download className="w-4 h-4" /> Ekspor CSV
            </button>
          </div>
        </div>

        {bulkFeedback && (
          <div className={`mt-3 p-3 rounded-lg text-xs font-semibold border ${bulkFeedback.type === 'success' ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-red-50 text-red-800 border-red-200'}`}>
            {bulkFeedback.text}
          </div>
        )}

        <PermissionGuard permission="admission:enroll">
          {selectedIds.length > 0 && (
            <div className="mt-3 p-3 rounded-xl bg-blue-50 border border-blue-200 flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs font-bold text-blue-900">
                {selectedIds.length} pendaftar dipilih untuk ditarik menjadi Data Siswa Aktif
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {availableClasses.length > 0 && (
                  <select
                    value={bulkClassName}
                    onChange={(e) => setBulkClassName(e.target.value)}
                    className="border border-blue-300 bg-white rounded-lg px-2.5 py-1.5 text-xs font-medium text-gray-700 outline-none"
                  >
                    <option value="">Kelas Awal: (Atur nanti di Kurikulum)</option>
                    {availableClasses.map((c) => (
                      <option key={c} value={c}>Kelas {c}</option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  onClick={handleBulkConvert}
                  disabled={bulkConverting}
                  className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {bulkConverting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UserCheck className="w-3.5 h-3.5" />}
                  Tarik Jadi Siswa Aktif
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds([])}
                  className="px-2.5 py-1.5 text-xs font-semibold text-blue-700 hover:underline"
                >
                  Batal
                </button>
              </div>
            </div>
          )}
        </PermissionGuard>
      </div>

      <div className="overflow-x-auto min-h-[400px]">
        <table className="w-full text-left text-sm whitespace-nowrap">
          <thead className="bg-gray-50 border-b border-gray-200">
            <tr>
              <th className="px-4 py-4 w-10 text-center">
                <input
                  type="checkbox"
                  title="Pilih semua pendaftar Lulus/Daftar Ulang di halaman ini"
                  checked={
                    paginatedData.filter(isEligibleForBulkConvert).length > 0 &&
                    paginatedData.filter(isEligibleForBulkConvert).every((a) => selectedIds.includes(a.id!))
                  }
                  onChange={(e) => {
                    const pageEligible = paginatedData.filter(isEligibleForBulkConvert).map((a) => a.id!);
                    if (e.target.checked) {
                      setSelectedIds(Array.from(new Set([...selectedIds, ...pageEligible])));
                    } else {
                      setSelectedIds(selectedIds.filter((id) => !pageEligible.includes(id)));
                    }
                  }}
                  className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                />
              </th>
              <th className="px-6 py-4 font-semibold text-gray-600 cursor-pointer hover:bg-gray-100 transition-colors" onClick={() => handleSort('registrationNumber')}>
                <div className="flex items-center">No. Registrasi <ArrowUpDown className="w-4 h-4 ml-1 opacity-50" /></div>
              </th>
              <th className="px-6 py-4 font-semibold text-gray-600 cursor-pointer hover:bg-gray-100 transition-colors" onClick={() => handleSort('fullName')}>
                <div className="flex items-center">Nama Calon Siswa <ArrowUpDown className="w-4 h-4 ml-1 opacity-50" /></div>
              </th>
              <th className="px-6 py-4 font-semibold text-gray-600">Gelombang</th>
              <th className="px-6 py-4 font-semibold text-gray-600">Status Utama</th>
              <th className="px-6 py-4 font-semibold text-gray-600">Daftar Ulang / Siswa</th>
              <th className="px-6 py-4 font-semibold text-gray-600 text-center">Aksi</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 bg-white">
            {loading ? (
              <tr>
                <td colSpan={7} className="text-center py-12 text-gray-500">
                  <div className="flex flex-col items-center justify-center">
                    <div className="w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mb-3"></div>
                    Memuat data...
                  </div>
                </td>
              </tr>
            ) : paginatedData.length === 0 ? (
              <tr>
                <td colSpan={7} className="text-center py-12 text-gray-500 bg-gray-50/50">
                  <div className="flex flex-col items-center justify-center">
                    <Search className="w-10 h-10 text-gray-300 mb-3" />
                    <p className="text-gray-900 font-medium">Tidak ada data pendaftar ditemukan.</p>
                    <p className="text-sm text-gray-500 mt-1">Coba sesuaikan filter atau kata kunci pencarian Anda.</p>
                  </div>
                </td>
              </tr>
            ) : (
              paginatedData.map((a) => {
                const canSelect = isEligibleForBulkConvert(a);
                return (
                <tr key={a.id} className="hover:bg-blue-50/50 transition-colors group">
                  <td className="px-4 py-4 text-center">
                    <input
                      type="checkbox"
                      disabled={!canSelect}
                      checked={Boolean(a.id && selectedIds.includes(a.id))}
                      onChange={() => {
                        if (!a.id) return;
                        setSelectedIds((prev) =>
                          prev.includes(a.id!) ? prev.filter((id) => id !== a.id) : [...prev, a.id!]
                        );
                      }}
                      title={canSelect ? 'Pilih untuk tarik massal jadi siswa' : 'Hanya pendaftar Lulus / Daftar Ulang yang belum menjadi siswa aktif'}
                      className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 disabled:opacity-30"
                    />
                  </td>
                  <td className="px-6 py-4 font-mono font-medium text-blue-700">{a.registrationNumber || <span className="text-gray-400 italic">Draft</span>}</td>
                  <td className="px-6 py-4">
                    <div className="font-medium text-gray-900">{a.fullName}</div>
                    <div className="text-xs text-gray-500 mt-0.5">
                      {a.schoolOrigin || '-'} {a.phone ? `• ${a.phone}` : ''}
                    </div>
                    {(a.kkUrl || a.ktpUrl) && (
                      <div className="flex items-center gap-1.5 mt-1">
                        {a.kkUrl && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">KK</span>}
                        {a.ktpUrl && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">KTP</span>}
                      </div>
                    )}
                  </td>
                  <td className="px-6 py-4 text-gray-600">
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-800">
                      {getWaveName(a.waveId)}
                    </span>
                  </td>
                  <td className="px-6 py-4">
                    <span className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-bold uppercase tracking-wider ${
                      ['VERIFIED', 'SELECTED', 'ENROLLED'].includes(a.status) ? 'bg-green-100 text-green-800 border border-green-200' :
                      ['REJECTED', 'NOT_SELECTED'].includes(a.status) ? 'bg-red-100 text-red-800 border border-red-200' :
                      a.status === 'WITHDRAWN' ? 'bg-slate-200 text-slate-800 border border-slate-300' :
                      ['DOCUMENT_REVISION', 'WAITLISTED'].includes(a.status) ? 'bg-orange-100 text-orange-800 border border-orange-200' :
                      ['SUBMITTED', 'DOCUMENT_REVIEW'].includes(a.status) ? 'bg-blue-100 text-blue-800 border border-blue-200' :
                      'bg-gray-100 text-gray-800 border border-gray-200'
                    }`}>
                      {a.status === 'WITHDRAWN' ? 'MENGUNDURKAN DIRI' : a.status.replace('_', ' ')}
                    </span>
                  </td>
                  <td className="px-6 py-4">
                    {a.convertedStudentUid ? (
                      <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-teal-100 text-teal-800 border border-teal-200">
                        SISWA AKTIF{a.assignedClassName ? ` • ${a.assignedClassName}` : ''}
                      </span>
                    ) : a.status === 'SELECTED' || a.status === 'ENROLLED' ? (
                      <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${
                        a.reRegistrationStatus === 'COMPLETED' ? 'bg-emerald-100 text-emerald-800' :
                        a.reRegistrationStatus === 'EXPIRED' ? 'bg-red-100 text-red-800' :
                        a.reRegistrationStatus === 'PENDING' ? 'bg-yellow-100 text-yellow-800' :
                        'bg-gray-100 text-gray-800'
                      }`}>
                        {a.reRegistrationStatus || 'BELUM DAFTAR ULANG'}
                      </span>
                    ) : (
                      <span className="text-gray-400 text-xs">-</span>
                    )}
                  </td>
                  <td className="px-6 py-4 text-center">
                    <button
                      onClick={() => setSelectedApplicantId(a.id!)}
                      className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-blue-600 hover:text-blue-800 hover:bg-blue-100 focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors"
                      title="Lihat Detail"
                    >
                      <Eye className="w-5 h-5" />
                    </button>
                  </td>
                </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Controls */}
      {!loading && filteredAndSorted.length > 0 && (
        <div className="px-6 py-4 border-t border-gray-100 bg-gray-50 flex items-center justify-between">
          <div className="text-sm text-gray-500">
            Menampilkan <span className="font-medium text-gray-900">{(currentPage - 1) * itemsPerPage + 1}</span> hingga <span className="font-medium text-gray-900">{Math.min(currentPage * itemsPerPage, filteredAndSorted.length)}</span> dari <span className="font-medium text-gray-900">{filteredAndSorted.length}</span> pendaftar
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
              disabled={currentPage === 1}
              className="p-1 rounded-lg border border-gray-300 bg-white text-gray-500 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
            <span className="text-sm font-medium text-gray-700 px-2">
              Halaman {currentPage} dari {totalPages}
            </span>
            <button
              onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))}
              disabled={currentPage === totalPages}
              className="p-1 rounded-lg border border-gray-300 bg-white text-gray-500 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </div>
        </div>
      )}

      {selectedApplicantId && (
        <ApplicantDetailModal
          applicantId={selectedApplicantId}
          onClose={() => setSelectedApplicantId(null)}
          onUpdate={() => fetchData()}
        />
      )}
    </div>
  );
}
