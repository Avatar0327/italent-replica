import type { FormInstance } from 'antd';
import { useEffect, useState } from 'react';
import { ApiError } from '../foundation/client.js';
import { usePermissions } from '../foundation/Permissions.js';
import { fieldAccess, type ObjectPermission } from '../foundation/permission-model.js';
import type { Latest } from '../foundation/forms/store.js';
import type { CommandForm } from '../foundation/forms/useCommandForm.js';
import { changedFields, refillDraft, type Values } from '../foundation/forms/values.js';
import { workplaceProvince } from './province-values.js';

type Read = () => Promise<Latest>;
type Recovery = { invalidate?: () => void; preview?: Values };
type Refill = (fields: readonly string[], objects: Record<string, ObjectPermission>) => void;
export function useProvinceDenial(form: FormInstance, object: string, key: string) {
  const { ensure } = usePermissions();
  const [state, set] = useState<{ key: string; reading: boolean; latest?: Latest; refill?: Refill }>();
  const current = state?.key === key ? state : undefined;
  const recover = async (error: unknown, command: CommandForm, read: Read, recovery?: Recovery) => {
    const rejected = command.peek();
    if (!(error instanceof ApiError) || ![403, 404].includes(error.status) || rejected?.status === 'unknown')
      return false;
    const draft = { ...form.getFieldsValue(true) };
    command.clear();
    form.setFieldValue(workplaceProvince, undefined);
    set({ key, reading: true });
    recovery?.invalidate?.();
    try {
      const permission = await ensure(object, new AbortController().signal, true);
      const latest = await read();
      const { [workplaceProvince]: _province, ...rest } = latest.values;
      const values = fieldAccess(permission, workplaceProvince).visible ? latest.values : rest;
      const preview = recovery?.preview;
      const edited = preview ? changedFields(draft, preview, Object.keys(draft)) : (rejected?.editedFields ?? []);
      const refill: Refill = (fields, objects) => {
        const submittable = objects[object] === permission ? fields.filter((field) => field !== workplaceProvince) : [];
        form.setFieldsValue(refillDraft({ values: draft, latest: values, edited, submittable }));
        set({ key, reading: false, latest: { ...latest, values } });
      };
      set({ key, reading: true, refill });
    } catch {
      set({ key, reading: false });
    }
    return true;
  };
  return { ...current, ready: !current || !!current.latest, recover };
}

export function useDeniedRefill(refill: Refill | undefined, editable: readonly string[]) {
  const { objects } = usePermissions().snapshot;
  useEffect(() => refill?.(editable, objects), [editable, objects, refill]);
}
