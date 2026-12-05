import type { ApplicationCommandRunner } from '../self-service/shared/application-command.js';
import { useEffect, useMemo } from 'react';
import { TransferForm, useTransferForm } from '../self-service/shared/index.js';
import type { TransferDraftState } from '../self-service/shared/useTransferForm.js';
import { employeeTransferAdapter } from './transfer-adapter.js';
import type { Profile } from './types.js';
import { text } from './messages.js';

export function EmployeeTransfer({
  tenantId,
  profile,
  onSaved,
  runCommand,
  pageDraft,
}: {
  tenantId: string;
  profile: Profile;
  onSaved: () => void;
  runCommand?: ApplicationCommandRunner;
  pageDraft?: TransferDraftState;
}) {
  const adapter = useMemo(() => employeeTransferAdapter(profile), [profile]);
  const state = useTransferForm(tenantId, 'employee', adapter, runCommand, undefined, false, pageDraft);
  useEffect(() => {
    if (state.saved) onSaved();
  }, [state.saved, onSaved]);
  const preview = state.model.preview;
  const showHrPositionHint = preview?.positionCleared && preview.form.fieldModes['preset:positionId'] !== 'editable';
  return (
    <section className="employee-transfer" aria-busy={state.busy || state.loadingPreview}>
      {state.error && <p role="alert">{state.error}</p>}
      {state.unknownCommand && (
        <p role="alert">
          {text.unknown}
          {state.unknownCommand}
        </p>
      )}
      {state.loadingPreview && <p role="status">{text.loading}</p>}
      {state.model.preview && (
        <TransferForm
          model={state.model}
          submitOnly
          busy={state.busy || !!state.unknownCommand || !!state.saved}
          actionsDisabled={state.loadingPreview}
          onSelection={state.selection}
          onField={state.field}
          onAction={() => {
            void state.submit('submit');
          }}
          onReferenceQuery={state.referenceQuery}
        />
      )}
      {!state.loadingPreview && showHrPositionHint && <p role="status">{text.positionCleared}</p>}
      <p>{text.referenceBoundary}</p>
      <fieldset disabled>
        <legend>{text.partTime}</legend>
        <p>{text.partTimeHint}</p>
      </fieldset>
    </section>
  );
}
