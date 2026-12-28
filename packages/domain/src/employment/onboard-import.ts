export const ONBOARD_COLUMNS: readonly {
  letter: string;
  title: string;
  key: string | null;
  required: boolean;
  object: string | null;
  field: string | null;
}[] = [];

export const onboardFileColumns = (_sheet: string) => ONBOARD_COLUMNS;
