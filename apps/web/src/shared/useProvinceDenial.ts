import type { FormInstance } from 'antd';
import { useEffect, useState } from 'react';
import { ApiError } from '../foundation/client.js';
import { usePermissions } from '../foundation/Permissions.js';
import { fieldAccess, type ObjectPermission } from '../foundation/permission-model.js';
import type { Latest } from '../foundation/forms/store.js';
import type { CommandForm } from '../foundation/forms/useCommandForm.js';
import { changedFields, projectFields, refillDraft, type Values } from '../foundation/forms/values.js';
import { workplaceProvince } from './province-values.js';

type Read = () => Promise<Latest & { publish?: () => void }>;
type Recovery = { invalidate?: () => void; preview?: Values };
type Refill = (fields: readonly string[], objects: Record<string, ObjectPermission>) => void;
type Retry = (ensure: ReturnType<typeof usePermissions>['ensure']) => Promise<void>;
export function useProvinceDenial(form: FormInstance, object: string, key: string) {
  const { ensure } = usePermissions();
  const [state, set] = useState<{ key: string; retry?: Retry; latest?: Latest; refill?: Refill }>();
  const current = state?.key === key ? state : undefined;
  const recover = async (error: unknown, command: CommandForm, read: Read, recovery?: Recovery) => {
    const rejected = command.peek();
    if (!(error instanceof ApiError) || ![403, 404].includes(error.status) || rejected?.status === 'unknown')
      return false;
    let draft = { ...form.getFieldsValue(true) };
    const cleared = projectFields({}, Object.keys(draft));
    command.clear();
    form.setFieldsValue(cleared);
    recovery?.invalidate?.();
    const preview = recovery?.preview;
    let edited = preview ? changedFields(draft, preview, Object.keys(draft)) : (rejected?.editedFields ?? []);
    const failed = () => set({ key, retry });
    const retry: Retry = async (loadPermission) => {
      set({ key });
      try {
        const permission = await loadPermission(object, new AbortController().signal, 'recovery');
        if (!permission) {
          draft = cleared;
          edited = [];
          return failed();
        }
        const result = await read().catch(() => undefined);
        const refill: Refill = (fields, objects) => {
          const submittable = fields.filter((field) => field !== workplaceProvince);
          if (!result || objects[object] !== permission) {
            edited = edited.filter((field) => submittable.includes(field));
            return failed();
          }
          const { publish, ...latest } = result;
          const { [workplaceProvince]: _province, ...rest } = latest.values;
          const values = fieldAccess(permission, workplaceProvince).visible ? latest.values : rest;
          form.setFieldsValue(refillDraft({ values: draft, latest: values, edited, submittable }));
          publish?.();
          set({ key, latest: { ...latest, values } });
        };
        set({ key, refill });
      } catch {
        failed();
      }
    };
    await retry(ensure);
    return true;
  };
  const retry = current?.retry;
  return { ...current, ready: !current || !!current.latest, recover, retry: retry && (() => void retry(ensure)) };
}

export function useDeniedRefill(refill: Refill | undefined, editable: readonly string[]) {
  const { objects } = usePermissions().snapshot;
  useEffect(() => refill?.(editable, objects), [editable, objects, refill]);
}
