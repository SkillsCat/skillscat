import type { SupportedLocale } from '$lib/i18n/config';
import { CATEGORY_SECTIONS } from '$lib/constants/categories';

const guidance: Record<string, [string, string]> = {
  "development": [
    "Use these skills to move from a reproducible issue or change request to a reviewable patch. Match the language, framework and test runner to your repository; compare the proposed diff and run your own checks before accepting edits.",
    "这类技能帮助你把可复现的问题或变更需求转化为可审查的代码修改。选择时核对语言、框架和测试工具是否匹配项目；采用修改前，检查差异并运行项目自身的验证。"
  ],
  "backend": [
    "Use these skills when designing service interfaces, changing data models or integrating identity and cache layers. Check the supported database or provider, migration behavior and required credentials before choosing a workflow.",
    "这类技能适用于服务接口设计、数据模型变更，以及身份认证和缓存集成。选择时检查支持的数据库或服务商、迁移行为和凭证要求，优先选用能在测试环境验证的工作流。"
  ],
  "frontend": [
    "Use these skills to build and refine interfaces. Compare framework support, keyboard interaction and responsive behavior; test generated components with real content at both narrow and wide viewport sizes.",
    "这类技能用于界面实现与体验改进。比较框架支持、键盘交互和响应式行为；生成组件后，使用真实内容分别检查窄屏与宽屏布局。"
  ],
  "devops": [
    "Use these skills to automate builds, delivery and infrastructure maintenance. Read which commands change remote resources, check provider compatibility and review rollback steps before running a deployment workflow.",
    "这类技能用于构建、交付和基础设施维护。使用前确认哪些命令会修改远程资源、是否兼容当前云平台，以及是否提供可执行的回滚步骤。"
  ],
  "quality": [
    "Use these skills to examine correctness, security and runtime behavior. Prefer a workflow that explains its findings and produces reproducible checks; compare results against your project conventions and measured baselines.",
    "这类技能用于检查正确性、安全性和运行表现。优先选择能够说明判断依据并提供可复现验证的工作流，再将结果与项目约定及实际测量基线对照。"
  ],
  "docs": [
    "Use these skills to document behavior and maintain explanations alongside code. Check which source files the workflow reads, whether examples are executable and how it keeps terminology consistent across languages.",
    "这类技能帮助你记录系统行为并让说明与代码保持一致。选择时检查它读取哪些源文件、示例是否可运行，以及多语言文档如何保持术语一致。"
  ],
  "data": [
    "Use these skills to collect, transform and examine datasets. Compare supported formats, data volume and handling of missing values; inspect a small sample before applying a transformation to the complete dataset.",
    "这类技能适用于数据采集、转换和分析。比较支持的格式、数据量与缺失值处理方式；先检查小样本结果，再对完整数据集执行转换。"
  ],
  "ai": [
    "Use these skills to connect model capabilities with repeatable agent workflows. Check the model or tool requirements, context inputs and evaluation examples; choose the smallest workflow that covers your actual task.",
    "这类技能帮助你把模型能力接入可重复的 agent 工作流。选择时核对模型或工具要求、上下文输入和评估示例，优先采用能够覆盖实际任务的简单流程。"
  ],
  "productivity": [
    "Use these skills to make recurring tasks repeatable, from file organization to command-line workflows. Compare required tools, the files they modify and whether a preview or dry run is available before applying changes.",
    "这类技能将文件整理、命令行操作等重复任务整理为可复用流程。选择时比较依赖工具、会修改的文件，以及是否支持预览或试运行。"
  ],
  "content": [
    "Use these skills to turn source material into drafts, edits or publishing assets. Check the intended audience and output format, then verify factual claims and adapt the result to your own voice before publishing.",
    "这类技能用于将素材转化为草稿、编辑结果或发布内容。选择时明确目标读者和输出格式，发布前核对事实并调整为自己的表达风格。"
  ],
  "lifestyle": [
    "Use these skills to structure research, learning and domain-specific tasks. Read the source instructions for the intended scope, required inputs and cited references; verify specialist conclusions against primary sources.",
    "这类技能帮助你组织研究、学习及领域任务。阅读源文件，确认适用范围、所需输入和参考依据；专业结论应结合一手资料核对。"
  ]
};

const catalanGuidance: Record<string, string> = {
  development: 'Aquests skills ajuden a passar d’un problema reproduïble a un canvi de codi revisable. Comprova que el llenguatge, el framework i les eines de proves coincideixin amb el projecte; revisa les diferències i executa les teves comprovacions abans d’acceptar els canvis.',
  backend: 'Per dissenyar interfícies de serveis, modificar models de dades o integrar autenticació i memòria cau. Comprova la base de dades o el proveïdor compatible, les migracions i les credencials necessàries abans de triar un flux de treball.',
  frontend: 'Per construir i millorar interfícies. Compara els frameworks compatibles, la navegació amb teclat i el disseny adaptable. Prova els components amb contingut real en pantalles estretes i amples.',
  devops: 'Per automatitzar compilacions, lliuraments i manteniment d’infraestructura. Identifica les ordres que modifiquen recursos remots, comprova la compatibilitat amb el proveïdor i revisa com desfer un desplegament abans d’executar-lo.',
  quality: 'Per revisar correcció, seguretat i comportament en execució. Prioritza fluxos que expliquin les conclusions i ofereixin comprovacions reproduïbles; contrasta els resultats amb les convencions del projecte i mesures de referència.',
  docs: 'Per documentar el comportament i mantenir les explicacions al costat del codi. Comprova els fitxers font consultats, si els exemples es poden executar i com es manté una terminologia coherent entre llengües.',
  data: 'Per recollir, transformar i analitzar dades. Compara formats compatibles, volum de dades i tractament dels valors absents. Revisa una mostra petita abans d’aplicar una transformació a tot el conjunt.',
  ai: 'Per connectar capacitats dels models amb fluxos repetibles d’agents. Comprova els requisits del model o de les eines, les dades d’entrada i els exemples d’avaluació. Tria el flux més senzill que cobreixi la tasca real.',
  productivity: 'Per fer repetibles tasques quotidianes, des de l’organització de fitxers fins a les ordres de terminal. Compara eines necessàries, fitxers modificats i opcions de previsualització abans d’aplicar canvis.',
  content: 'Per convertir material de referència en esborranys, revisions o contingut publicable. Defineix el públic i el format, verifica els fets i adapta el resultat a la teva veu abans de publicar-lo.',
  lifestyle: 'Per estructurar recerca, aprenentatge i tasques especialitzades. Llegeix les instruccions originals, comprova l’abast i les entrades necessàries, i contrasta les conclusions especialitzades amb fonts primàries.',
};

const japaneseGuidance: Record<string, string> = {
  development: 'プロジェクトと同じ言語やテスト環境に対応するスキルを選びましょう。適用前に差分を読み、テストを実行してください。',
  backend: 'API やデータモデルを変更する場合は、対応するデータベース、移行手順、必要な権限を確認し、テスト環境で試しましょう。',
  frontend: '利用中のフレームワークに対応しているかを確認し、狭い画面での表示やキーボード操作も試しましょう。',
  devops: 'ビルドやデプロイの自動化では、変更対象の環境とリソース、失敗時に元に戻す手順を確認してください。',
  quality: 'レビューやテストには、問題の再現手順と検証結果を示せるスキルが便利です。プロジェクトの基準と照らし合わせましょう。',
  docs: '文書の作成・更新に使う場合は、参照するファイルと出力形式を確認し、例が現在のコードで動くか試しましょう。',
  data: '入力形式とデータの送信先を確認し、小さなサンプルで集計結果を検証しましょう。',
  ai: '必要なモデルやツール、入力データを確認し、実際のタスクに近い例で出力を比較しましょう。',
  productivity: '繰り返し作業を自動化するときは、連携先と変更されるファイルを確認し、プレビューで結果を確かめましょう。',
  content: '想定する読者と出力形式に合ったスキルを選びましょう。公開前に事実を確認し、表現を整えてください。',
  lifestyle: '調査や学習に使う前に、対象範囲と必要な入力を確認し、重要な結論は一次資料と照合しましょう。',
};

const koreanGuidance: Record<string, string> = {
  development: '프로젝트의 언어와 테스트 환경에 맞는 스킬을 고르세요. 적용하기 전에 변경 내용을 검토하고 테스트를 실행하세요.',
  backend: 'API나 데이터 모델을 변경할 때는 지원하는 데이터베이스, 마이그레이션 절차와 필요한 권한을 확인한 뒤 테스트 환경에서 먼저 실행하세요.',
  frontend: '사용 중인 프레임워크를 지원하는지 확인하고 작은 화면과 키보드로도 조작해 보세요.',
  devops: '빌드나 배포를 자동화하기 전에 어떤 환경과 리소스가 변경되는지, 실패 시 어떻게 복구하는지 확인하세요.',
  quality: '문제를 재현하는 절차와 검증 결과를 제공하는 스킬을 고르고 프로젝트 기준에 맞춰 결과를 검토하세요.',
  docs: '문서 작성에 참조하는 파일과 출력 형식을 확인하세요. 예제가 현재 코드에서 동작하는지도 테스트하세요.',
  data: '입력 형식과 데이터 전송 대상을 확인하고 작은 표본으로 집계 결과를 검증하세요.',
  ai: '필요한 모델과 도구, 입력 데이터를 확인하고 실제 작업에 가까운 예제로 결과를 비교하세요.',
  productivity: '반복 작업을 자동화할 때는 연동되는 서비스와 변경되는 파일을 확인하고 미리 보기로 결과를 점검하세요.',
  content: '독자와 출력 형식에 맞는 스킬을 고르세요. 게시하기 전에 사실을 확인하고 문장을 다듬으세요.',
  lifestyle: '조사나 학습에 활용할 때는 적용 범위와 필요한 입력을 확인하고 주요 결론을 원자료와 대조하세요.',
};

const localizedGuidance = { ca: catalanGuidance, ja: japaneseGuidance, ko: koreanGuidance };

export function categoryGuide(slug: string, locale: SupportedLocale | boolean) {
  const section = CATEGORY_SECTIONS.find((item) => item.categories.some((category) => category.slug === slug));
  const language = typeof locale === 'boolean' ? (locale ? 'zh-CN' : 'en') : locale;
  if (!section) return { text: undefined, related: [] };
  const text = language === 'en' || language === 'zh-CN'
    ? guidance[section.id]?.[language === 'zh-CN' ? 1 : 0]
    : localizedGuidance[language][section.id];
  return {
    text,
    related: section.categories.filter((category) => category.slug !== slug).slice(0, 4),
  };
}
