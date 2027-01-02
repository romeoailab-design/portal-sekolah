import React from 'react';
import { ArrowUpDown } from 'lucide-react';

export interface TableSortOption<T extends string = string> {
  value: T;
  label: string;
}

interface TableSortControlProps<T extends string = string> {
  value: T;
  onChange: (next: T) => void;
  options: readonly TableSortOption<T>[];
  label?: string;
  className?: string;
  compact?: boolean;
}

/**
 * Lightweight, consistent sorting selector for EduOS tables & directory lists.
 */
export function TableSortControl<T extends string = string>({
  value,
  onChange,
  options,
  label = 'Urutkan',
  className = '',
  compact = false,
}: TableSortControlProps<T>) {
  return (
    <div
      className={`inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white ${
        compact ? 'px-2 py-1 text-xs' : 'px-2.5 py-1.5 text-xs sm:text-sm'
      } text-slate-700 shadow-xs ${className}`}
    >
      <ArrowUpDown className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
      <span className="hidden sm:inline text-slate-500 font-medium">{label}:</span>
      <select
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        className="bg-transparent font-medium text-slate-800 focus:outline-none cursor-pointer pr-1"
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export default TableSortControl;
