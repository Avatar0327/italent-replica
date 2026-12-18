import { defineTable } from '../../route-policy/index.js';
import {
  all,
  BAD_REQUEST,
  button,
  fixed,
  guardScope,
  noButton,
  NOT_FOUND,
  object,
  projector,
  write,
} from '../../route-policy/presets.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { MATERIAL } from './material-list.js';
import { MATERIAL_BUTTONS, type MaterialAction } from './material-work-access.js';

const scope = guardScope('onboarding.requireMaterialTarget', NOT_FOUND);
const view = (fields: ReturnType<typeof fixed> | ReturnType<typeof projector>) =>
  [EMPLOYMENT_OBJECT, MATERIAL].map((code) =>
    object({ object: code, operation: 'view', scope, fields, button: noButton('双对象与材料范围复核') }),
  );

function change(action: MaterialAction) {
  const attachment = action === 'register' || action === 'upload';
  const fields = attachment
    ? projector('attachments.receipt', 'onboarding.materialAttachmentReceipt')
    : fixed(action === 'remind' ? ['status'] : ['id', 'revision', 'status'], 'R2-T01 §9.1 材料办理最小回执');
  const mapped = MATERIAL_BUTTONS[attachment ? 'submit' : action];
  const controls = {
    register: ['filename', 'contentType', 'byteSize', 'sha256'],
    upload: ['base64'],
    submit: ['attachmentIds'],
    receive: ['version'],
    remind: [],
  }[action];
  return all(
    [
      ...view(fields),
      object({ object: EMPLOYMENT_OBJECT, operation: 'update', scope, fields, button: button(mapped, 'detail') }),
      object({ object: MATERIAL, operation: 'update', scope, fields, button: noButton('材料办理按钮由任职对象判定') }),
    ],
    fields,
    {
      invalidId: BAD_REQUEST,
      write: write(
        { guard: 'onboarding.requireMaterialWorkAccess' },
        'onboarding.requireMaterialTarget',
        'onboarding.requireMaterialTarget',
        {
          ledger: 'single',
          controls: action === 'remind' ? controls : ['businessRevision', ...controls],
          preconditions: [
            'onboarding.assertMaterialRevision',
            ...(action === 'upload' ? ['onboarding.requireMaterialUploadOwner'] : []),
            ...(action === 'submit' || attachment ? ['onboarding.assertMaterialCanSubmit'] : []),
          ],
        },
      ),
    },
  );
}

const download = projector('attachments.readCarrierAttachment', 'onboarding.materialAttachmentBytes');
export const MATERIAL_WORK_POLICIES = defineTable('onboarding', {
  'POST /entries/:businessId/materials/remind': change('remind'),
  'POST /entries/:businessId/materials/:id/submit': change('submit'),
  'POST /entries/:businessId/materials/:id/receive': change('receive'),
  'POST /entries/:businessId/materials/:id/attachments': change('register'),
  'POST /entries/:businessId/materials/:id/attachments/:fileId/upload': change('upload'),
  'GET /entries/:businessId/materials/:id/submissions/:submissionId/attachments/:fileId/content': all(
    view(download),
    download,
    { invalidId: BAD_REQUEST },
  ),
});
