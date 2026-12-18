import { Alert, Button, Flex, Form, Select } from 'antd';
import { useEffect, useState } from 'react';
import { useApiClient, useSession } from '../foundation/Session.js';
import { useFormLock } from '../foundation/forms/FormLock.js';
import type { Values } from '../foundation/forms/values.js';
import { provinceText as text } from './province-messages.js';
import { workplaceProvince } from './province-values.js';

interface Option {
  value: string;
  label: string;
}

type Directory = { key: string; options?: Option[]; failed?: true };
const path = '/api/tenant/insurance/regions';

export function ProvinceRecoveryNotice({ retry }: { retry?: () => void }) {
  return retry ? (
    <Alert type="error" message={text.recoveryFailed} action={<Button onClick={retry}>{text.reread}</Button>} />
  ) : null;
}

export function provinceOptions(raw: unknown): Option[] {
  const items = (raw as { items?: unknown[] } | null)?.items;
  if (!Array.isArray(items) || !items.length || items.length >= 500) throw new Error(text.failed);
  const seen = new Set<string>();
  return items.map((item) => {
    const { level, code, name } = (item ?? {}) as Record<string, unknown>;
    if (
      level !== 1 ||
      typeof code !== 'string' ||
      !/^[0-9]{6}$/.test(code) ||
      typeof name !== 'string' ||
      !name.trim() ||
      seen.has(code)
    )
      throw new Error(text.failed);
    seen.add(code);
    return { value: code, label: name };
  });
}

function useProvinces(enabled: boolean) {
  const api = useApiClient();
  const { tenantId, identityKey } = useSession();
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([tenantId, identityKey, enabled, attempt]);
  const [result, setResult] = useState<Directory>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void api
      .request(path, { signal: controller.signal })
      .then(provinceOptions)
      .then(
        (options) => {
          if (!controller.signal.aborted) setResult({ key, options });
        },
        () => {
          if (!controller.signal.aborted) setResult({ key, failed: true });
        },
      );
    return () => controller.abort();
  }, [api, enabled, key]);
  const current = result?.key === key ? result : undefined;
  return { ...current, loading: enabled && !current, retry: () => setAttempt((value) => value + 1) };
}

function DirectoryError({ retry }: { retry(): void }) {
  return (
    <span role="alert">
      {text.failed}
      <Button type="link" size="small" onClick={retry}>
        {text.retry}
      </Button>
    </span>
  );
}

export function ProvinceName({ value }: { value: unknown }) {
  const code = typeof value === 'string' ? value : undefined;
  const directory = useProvinces(!!code);
  const name = directory.options?.find((item) => item.value === code)?.label;
  return (
    <>
      {name ?? code ?? text.empty}
      {code && directory.loading && <span role="status"> {text.loading}</span>}
      {code && !directory.loading && !name && <DirectoryError retry={directory.retry} />}
    </>
  );
}

export function EmploymentProvince({ values, editable }: { values: Values; editable: boolean }) {
  if (!Object.hasOwn(values, workplaceProvince)) return null;
  return editable ? (
    <Form.Item name={workplaceProvince} label={text.place} preserve={false}>
      <ProvinceSelect label={text.place} />
    </Form.Item>
  ) : (
    <Form.Item label={text.place}>
      <ProvinceName value={values[workplaceProvince]} />
    </Form.Item>
  );
}

export function ProvinceSelect({
  id,
  label,
  value,
  disabled,
  onChange,
}: {
  id?: string;
  label: string;
  value?: string | null;
  disabled?: boolean;
  onChange?(value: string | null): void;
}) {
  const lock = useFormLock(disabled);
  const directory = useProvinces(true);
  const options = directory.options ?? [];
  const change = lock.guard((next?: string) => {
    if (!directory.options) return;
    if (next === undefined || options.some((option) => option.value === next)) onChange?.(next ?? null);
  });
  return (
    <Flex vertical>
      <Select
        id={id}
        aria-label={label}
        showSearch
        allowClear
        virtual={false}
        loading={directory.loading}
        disabled={lock.disabled || !directory.options}
        placeholder={text.empty}
        value={value ?? undefined}
        options={options}
        filterOption={(query, option) => !!option && [option.value, option.label].some((item) => item.includes(query))}
        onChange={change}
      />
      {directory.failed && <DirectoryError retry={directory.retry} />}
    </Flex>
  );
}
