import { PERSONNEL_OBJECT as profile } from '../personnel/catalog.js';
import { SUBSETS } from '../personnel/fields.js';

export const ONBOARD_SHEET = '人员';
const employee = 'TenantBase.Employee';
const record = 'TenantBase.EmploymentRecord';
const education = SUBSETS.education.objectCode;

function column<K extends string>(
  letter: string,
  title: string,
  key: K,
  object: string,
  rule: string,
  field: string = key,
  limit = 2000,
) {
  return { letter, title, key, object, field, rule, limit, required: title.startsWith('*') };
}

// F-645 A1，DEC-1536② 原系统编码不借用工号的查看权，未定义 sourceCode 权限时隐藏。
export const ONBOARD_COLUMNS = [
  { letter: 'A', title: '导入结果', key: null, object: null, field: null, required: false, rule: '请留空' },
  column('B', '*原系统人员编码', 'sourceCode', employee, '最多100字符，文件内唯一', 'sourceCode', 100),
  column('C', '*工号', 'code', employee, '最多100字符，不区分大小写，租户内唯一', 'code', 100),
  column('D', '*姓名', 'name', employee, '最多200字符', 'name', 200),
  column('E', '*电子邮件', 'email', profile, '兼作登录邮箱，文件内唯一', 'email', 320),
  column('F', '*部门编码', 'departmentCode', record, '填写启用部门的原系统编码', 'departmentId', 100),
  column('G', '*入职日期', 'entryDate', record, '按yyyy-mm-dd填写，不晚于租户当日', 'effectiveDate'),
  column('H', '职位编码', 'positionCode', record, '填写职位原系统编码', 'positionId', 100),
  column('I', '职务编码', 'postCode', record, '填写职务原系统编码', 'postId', 100),
  column('J', '职级编码', 'levelCode', record, '填写职级原系统编码', 'levelId', 100),
  column('K', '参加工作日期', 'workDate', profile, '按yyyy-mm-dd填写'),
  column('L', '工作地点', 'place', record, '最多2000字符'),
  column('M', '工作地省份编码', 'placeRegionCode', record, '填写六位省份编码'),
  column('N', '身份证号', 'idNumber', profile, '按人员档案填写身份证号'),
  column('O', '手机号码', 'mobilePhone', profile, '按人员档案填写手机号码'),
  column('P', '个人邮箱', 'personalEmail', profile, '填写有效邮箱地址', 'backupMail', 320),
  column('Q', '性别', 'gender', profile, '填写男、女或保密'),
  column('R', '出生日期', 'birthday', profile, '按yyyy-mm-dd填写'),
  column('S', '民族', 'nation', profile, '填写档案民族选项的全名'),
  column('T', '政治面貌', 'politicalStatus', profile, '填写档案政治面貌选项的全名'),
  column('U', '户籍所在地', 'householdAddress', profile, '按人员档案填写户籍所在地'),
  column('V', '籍贯', 'registAddress', profile, '按人员档案填写籍贯'),
  column('W', '籍贯省份编码', 'nativeRegionCode', profile, '填写六位省份编码'),
  column('X', '毕业学校', 'school', education, '学校或专业任一有值就新增教育经历'),
  column('Y', '专业', 'major', education, '与毕业学校合为一条教育经历'),
  column('Z', '员工类型', 'employType', record, '内部员工、实习生或外部人员，默认内部员工'),
  column('AA', '用工关系', 'employmentType', record, '填写本租户用工关系名称', 'employmentType', 200),
  column('AB', '直接上级工号', 'directManagerCode', record, '填写上级原系统编码或工号', 'directManagerId', 100),
  column('AC', '备注', 'remarks', record, '最多2000字符'),
] as const;

export const onboardFileColumns = (sheet: string) => (sheet === ONBOARD_SHEET ? ONBOARD_COLUMNS : []);
