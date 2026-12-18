import { ProvinceName, ProvinceSelect } from '../shared/ProvinceField.js';
import { provinceText } from '../shared/province-messages.js';
import { text } from './messages.js';
import { province, provinceMode } from './province.js';
import type { TransferFormProps } from './types.js';

export function ProvincePair({ model, busy, onField, writable }: TransferFormProps & { writable: boolean }) {
  const mode = provinceMode(model);
  if (mode !== 'editable' && mode !== 'readonly') return null;
  const before = model.preview!.before?.fields;
  const current = model.preview!.fields[province];
  const value = mode === 'editable' && Object.hasOwn(model.fields, province) ? model.fields[province] : current;
  const label = `${text.updated}${provinceText.place}`;
  return (
    <div className="transfer-field-pair">
      {before && Object.hasOwn(before, province) && (
        <div className="transfer-before">
          <span>
            {text.original}
            {provinceText.place}
          </span>
          <output>
            <ProvinceName value={before[province]} />
          </output>
        </div>
      )}
      <div>
        <span>{label}</span>
        {mode === 'editable' && writable ? (
          <ProvinceSelect
            label={label}
            disabled={busy}
            value={typeof value === 'string' ? value : null}
            onChange={(next) => onField?.('preset', province, next)}
          />
        ) : (
          <output>
            <ProvinceName value={current} />
          </output>
        )}
      </div>
    </div>
  );
}
