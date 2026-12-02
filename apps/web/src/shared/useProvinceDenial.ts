import type { FormInstance } from 'antd';
import { useState } from 'react';
import { ApiError } from '../foundation/client.js';
import { usePermissions } from '../foundation/Permissions.js';
import { fieldAccess } from '../foundation/permission-model.js';
import type { Latest } from '../foundation/forms/store.js';
import type { CommandForm } from '../foundation/forms/useCommandForm.js';
import { refillDraft } from '../foundation/forms/values.js';
import { workplaceProvince } from './province-values.js';

type Read = () => Promise<Latest>;
export function useProvinceDenial(form: FormInstance, object: string, key: string) {
  const { ensure } = usePermissions();
  const [state, set] = useState<{ key: string; reading: boolean; latest?: Latest }>();
  const current = state?.key === key ? state : undefined;
  const recover = async (error: unknown, command: CommandForm, read: Read, invalidate?: () => void) => {
    const rejected = command.peek();
    if (!(error instanceof ApiError) || ![403, 404].includes(error.status) || rejected?.status === 'unknown')
      return false;
    command.clear();
    form.setFieldValue(workplaceProvince, undefined);
    set({ key, reading: true });
    invalidate?.();
    try {
      const permission = await ensure(object, new AbortController().signal, true);
      const latest = await read();
      const { [workplaceProvince]: _province, ...rest } = latest.values;
      const values = fieldAccess(permission, workplaceProvince).visible ? latest.values : rest;
      if (rejected?.status === 'rejected') {
        const filled = refillDraft({
          values: form.getFieldsValue(),
          latest: values,
          edited: rejected.editedFields.filter((field) => field !== workplaceProvince),
          submittable: rejected.editableFields,
        });
        form.setFieldsValue(filled);
      }
      set({ key, reading: false, latest: { ...latest, values } });
    } catch {
      set({ key, reading: false });
    }
    return true;
  };
  return { ...current, ready: !current || !!current.latest, recover };
}
