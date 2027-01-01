import {
  SANDBOX_TEMPLATE_MISSING,
  type CalibrationSignal,
  type LoopTraceStatus,
} from '../../../shared/panel'
import {
  openRouterSentences,
  settingsOff,
  type DoctorTriedSentences,
} from '../../../shared/doctor-say'

import type { Copy } from './en'

/** What the doctor tried to read, after "Não sei:". */
const TRIED: DoctorTriedSentences = {
  settings: (v) => `ler as configurações de ${v.repo}`,
  branches: (v) => `ler as branches de ${v.repo}`,
  labels: (v) => `ler os labels de ${v.repo}`,
  required: (v) => `ler os checks que ${v.integration} exige em ${v.repo}`,
  recent: (v) => `ler os checks dos commits recentes de ${v.integration} em ${v.repo}`,
  publish: (v) => `ler como ${v.repo} publica`,
  recipe: (v) => `ler ${v.path} de ${v.repo}`,
  installation: (v) => `ler a instalação do GitHub App em ${v.repo}`,
  events: () => 'ler os eventos que o GitHub App assina',
  runs: (v) => `ler as execuções que falharam em ${v.repo}`,
  sandboxes: () => 'listar os sandboxes que a conta tem ativos',
  image: () => 'ler se o provedor de sandbox tem o template da imagem do repositório',
  token: (v) => `gerar um token para ${v.repo}`,
  merge_settings: (v) => `ler as configurações de merge de ${v.repo}`,
  security_pass: (v) => `ler a última revisão de segurança de ${v.repo}`,
  merge_queue: (v) => `ler os rulesets de ${v.branches} em ${v.repo}`,
  proofs: (v) => `ler as provas dos checks de ${v.repo}`,
  file: (v) => `ler ${v.path} em ${v.ref} de ${v.repo}`,
  monitor_deliveries: (v) =>
    `ler as entregas dos monitores do LoopTrace das observações de configuração abertas de ${v.repo}`,
  looptrace: (v) => `ler a versão e a prontidão do LoopTrace atrás do Console em ${v.urls}`,
  trust: (v) => `ler a versão da camada de confiança atrás do Console em ${v.urls}`,
  trust_events: (v) =>
    `ler os eventos de aplicação de política do último dia da camada de confiança em ${v.urls}`,
  trust_guard: () => 'ler a última vez que a guarda da camada de confiança não respondeu',
}

/** What was tried, in Portuguese when the code is one this panel knows, and as the server said it otherwise. */
const tried = (v: Record<string, string>) => TRIED[v.what as keyof typeof TRIED]?.(v) ?? v.tried

/** How a read failed, in Portuguese; the raw error stays in it when the kind is not one this panel knows. */
const failure = (v: Record<string, string>) => {
  if (v.errorKind === 'github_status') {
    return `o GitHub respondeu ${v.errorStatus}${v.errorDetail ? `: ${v.errorDetail}` : ''}`
  }
  if (v.errorKind === 'network') return `a conexão falhou: ${v.error}`
  if (v.errorKind === 'app_not_installed') {
    return `o GitHub App não está instalado em ${v.errorRepo}`
  }
  return v.error ?? ''
}

/** Why a recipe cannot be used, by kind. */
const TYPES: Record<string, string> = {
  string: 'um texto',
  array: 'uma lista',
  object: 'um objeto',
  number: 'um número',
  boolean: 'verdadeiro ou falso',
}
/** What a field has too few or too many of: the characters of a text, the items of a list. */
const unitOf = (v: Record<string, string>, n: string) =>
  v.origin === 'array'
    ? `${n} ${n === '1' ? 'item' : 'itens'}`
    : `${n} ${n === '1' ? 'caractere' : 'caracteres'}`

/** The rule an invalid recipe broke, in Portuguese; the English reason for a rule not listed. */
const RULES: Record<string, (v: Record<string, string>) => string> = {
  type: (v) => `deve ser ${TYPES[v.expected ?? ''] ?? v.expected ?? 'de outro tipo'}`,
  too_small: (v) => `deve ter ao menos ${unitOf(v, v.limit ?? '')}`,
  too_big: (v) => `deve ter no máximo ${unitOf(v, v.limit ?? '')}`,
  unknown_keys: (v) => `tem campos que a receita não conhece: ${v.keys}`,
  hostname: () => 'não é um nome de host',
}

const RECIPE_WHY: Record<string, (v: Record<string, string>) => string> = {
  not_json: (v) => {
    const place = v.line
      ? ` (linha ${v.line}, coluna ${v.column})`
      : v.position
        ? ` (posição ${v.position})`
        : ''
    return `ele não é um JSON válido${place}`
  },
  invalid: (v) => {
    const rule = RULES[v.rule ?? '']
    return rule ? `${v.at || 'o arquivo'} ${rule(v)}` : (v.detail ?? '')
  },
  status: (v) => `o GitHub respondeu ${v.detail} ao lê-lo`,
}

// The knowledge mirror stores OKF findings as text. Match only complete factory
// messages, keeping the original path, versions and any YAML parser output.
function okfProblem(problem: string): string {
  if (problem === 'index.md is missing at the root') return 'Falta o arquivo index.md na raiz'
  if (problem === 'index.md at the root does not say okf_version')
    return 'index.md na raiz não informa okf_version'
  const version = /^index\.md at the root says okf_version (.*); the factory writes (\S+)$/s.exec(
    problem,
  )
  if (version)
    return `index.md na raiz informa okf_version ${version[1]}, mas a fábrica grava a versão ${version[2]}`
  const match =
    /^(index\.md at the root|.*\.[mM][dD]) (has no front matter|has no type in its front matter|has front matter that is not a mapping|has front matter that is not YAML \((.*)\))$/s.exec(
      problem,
    )
  if (!match) return problem
  const path = match[1] === 'index.md at the root' ? 'index.md na raiz' : match[1]
  switch (match[2]) {
    case 'has no front matter':
      return `${path} não tem metadados`
    case 'has no type in its front matter':
      return `${path} não informa type nos metadados`
    case 'has front matter that is not a mapping':
      return `${path} tem metadados que não formam um mapa`
    default:
      return `${path} tem metadados em YAML inválido (${match[3]})`
  }
}

// The supervisor writes a finding's detail in English (`server/factory/supervise.ts`).
// Translate only its fixed sentences; anything else, such as a job's error, is shown as is.
const JOB_VERBS: Record<string, string> = {
  run: 'executá-la',
  merge: 'fazer o merge dela',
  resume: 'retomá-la',
}

const findingDetails: [RegExp, (m: RegExpExecArray) => string][] = [
  [
    /^a snapshot(?: of (\d+) MB)? that no waiting question needs$/,
    (m) =>
      m[1] === undefined
        ? 'um instantâneo de que nenhuma pergunta em espera precisa'
        : `um instantâneo de ${m[1]} MB de que nenhuma pergunta em espera precisa`,
  ],
  [
    /^in (\S+) and silent for (\d+) minutes, longer than any run should take$/,
    (m) =>
      `em ${m[1]} e sem notícias há ${m[2]} minutos, mais do que qualquer execução deveria levar`,
  ],
  [
    /^it was answered (\d+) minutes ago and no job is left to resume it$/,
    (m) => `foi respondida há ${m[1]} minutos e não sobrou nenhum job para retomá-la`,
  ],
  [
    /^it is queued, and no job is left to run it$/,
    () => 'está na fila e não sobrou nenhum job para executá-la',
  ],
  [
    /^the review approved it and it waits in merge, and no job is left to merge it$/,
    () => 'a revisão aprovou e ela espera no merge, e não sobrou nenhum job para fazer o merge',
  ],
  [
    /^the default branch went red and the revert was never confirmed opened; check the repository$/,
    () =>
      'a branch padrão ficou vermelha e a abertura da reversão nunca foi confirmada; verifique o repositório',
  ],
  [
    /^the job that should (run|merge|resume) it failed: (.*)$/s,
    (m) =>
      `o job que deveria ${JOB_VERBS[m[1]]} falhou: ${m[2] === 'no reason given' ? 'nenhum motivo informado' : m[2]}`,
  ],
]

function findingDetail(detail: string): string {
  for (const [pattern, say] of findingDetails) {
    const m = pattern.exec(detail)
    if (m) return say(m)
  }
  return detail
}

function dockerReason(reason: string): string {
  switch (reason) {
    case "the docker command is not on the server's PATH":
      return 'o comando docker não está no PATH do servidor'
    case "the factory's service user may not open the Docker socket":
      return 'o usuário do serviço da fábrica não tem permissão para abrir o socket do Docker'
    case 'the Docker daemon is not running, or its socket is not where the client looks':
      return 'o serviço do Docker está parado ou o socket não está onde o cliente procura'
    case 'docker ps failed':
      return 'o comando docker ps falhou'
    default:
      return reason.replace(/^no answer within (\d+(?:\.\d+)?) s$/, 'sem resposta em $1 s')
  }
}

// Errors from the credential checks, GitHub client and stored sync state arrive
// as strings. Translate only the factory's wrapper, never the provider's reply.
const setupErrors: [RegExp, string][] = [
  [
    /^(FACTORY_(?:CLAUDE|CODEX)_AUTH) must be api-key or subscription, got (.*)$/s,
    '$1 deve ser api-key ou subscription, mas recebeu $2',
  ],
  [
    /^CLAUDE_CODE_OAUTH_TOKEN is not set \(run `claude setup-token`\)$/,
    'CLAUDE_CODE_OAUTH_TOKEN não está configurado (execute `claude setup-token`)',
  ],
  [
    /^CLAUDE_CODE_OAUTH_TOKEN is not set \(run `claude setup-token`\), and neither is ANTHROPIC_API_KEY$/,
    'CLAUDE_CODE_OAUTH_TOKEN não está configurado (execute `claude setup-token`) e ANTHROPIC_API_KEY também não',
  ],
  [/^OPENAI_API_KEY is not set$/, 'OPENAI_API_KEY não está configurada'],
  [
    /^no Codex login in (.*) \(connect Codex from the Setup page\)$/s,
    'Não há login do Codex em $1 (conecte o Codex na página Configuração)',
  ],
  [
    /^OPENAI_API_KEY is not set and there is no Codex login in (.*) \(connect Codex from the Setup page\)$/s,
    'OPENAI_API_KEY não está configurada e não há login do Codex em $1 (conecte o Codex na página Configuração)',
  ],
  [
    /^GitHub answered (\d+) listing installations$/,
    'O GitHub respondeu $1 ao listar as instalações',
  ],
  [
    /^GitHub answered (\d+) minting a listing token$/,
    'O GitHub respondeu $1 ao gerar o token de listagem',
  ],
  [
    /^GitHub answered (\d+) listing repositories$/,
    'O GitHub respondeu $1 ao listar os repositórios',
  ],
  [/^GitHub answered (\d+) listing deliveries$/, 'O GitHub respondeu $1 ao listar as entregas'],
  [/^GitHub answered (\d+) reading the App$/, 'O GitHub respondeu $1 ao consultar o aplicativo'],
  [
    /^GitHub described the App without its slug, owner or events: /,
    'O GitHub não informou o identificador, o proprietário ou os eventos do aplicativo: ',
  ],
  [
    /^GitHub rate limit spent: (\S+ \S+) was refused with (\d+) for the (\S+) limit, until (\d{4}-\S+)/,
    'Limite do GitHub atingido: $1 recebeu $2 pelo limite de $3 até $4',
  ],
  [/^the GitHub App is not installed on (\S+)$/, 'O GitHub App não está instalado em $1'],
  [
    /^GitHub answered (\d+) looking up the installation of (\S+)$/,
    'O GitHub respondeu $1 ao consultar a instalação de $2',
  ],
  [
    /^GitHub answered (\d+) minting a token for (\S+)$/,
    'O GitHub respondeu $1 ao gerar um token para $2',
  ],
  [/^GitHub answered (\d+) reading (\S+\/\S+): /, 'O GitHub respondeu $1 ao ler $2: '],
  [
    /^(\S+) has no branch (\S+) to read the rules from$/,
    '$1 não tem a branch $2 para ler as regras',
  ],
  [
    /^the remote (\S+) moved; the next pass fetches it and tries again$/,
    'A branch remota $1 mudou. A próxima execução vai buscá-la e tentar de novo',
  ],
  [/^git (\S+) exited (\d+): /, 'git $1 terminou com código $2: '],
  [/^git (\S+) exited by a signal: /, 'git $1 foi interrompido por um sinal: '],
  [/^not a branch name git can take: /, 'Nome de branch inválido para o git: '],
  [/^not a commit id: /, 'Identificador de commit inválido: '],
]

function setupError(error: string): string {
  for (const [pattern, translated] of setupErrors) {
    if (pattern.test(error)) return error.replace(pattern, translated)
  }
  return error
}

/** The panel's text in Brazilian Portuguese. Typed against English: a missing or extra key does not compile. */
export const ptBR: Copy = {
  skills: {
    duplicate: 'Nome duplicado',
    refused: 'Habilidade recusada. Confira o manifesto e as ações automáticas.',
    legacy: 'Sem histórico de habilidades',
    title: 'Habilidades',
    intro:
      'Escolha as habilidades de cada função. As opções do repositório prevalecem sobre as globais. Mudanças na fábrica executam pnpm evals:check e podem gerar custos.',
    sources: 'Fontes de habilidades',
    repository: 'Repositório GitHub (dono/nome)',
    ref: 'Branch, tag ou commit',
    path: 'Diretório (em branco para a raiz)',
    hooks: 'Permitir hooks automáticos no sandbox',
    pin: 'Salvar e fixar commit',
    update: 'Atualização disponível',
    unknown: 'Commit desconhecido',
    edit: 'Editar fonte',
    refresh: 'Atualizar',
    catalog: 'Habilidades disponíveis',
    scope: 'Editar escopo',
    global: 'Global',
    inherit: 'Usar opções globais',
    unavailable:
      'Não foi possível ler as habilidades do repositório. Confira o acesso e os arquivos.',
  },
  configuration: {
    writers: 'ou usuários com permissão verificada de escrita, manutenção ou administração',
    answerFilter:
      'Apenas autores com vínculo de confiança ou permissão de escrita verificada podem responder. Selecionar vínculos limita as respostas a esses grupos, mesmo para quem tem permissão de escrita verificada.',
    intakeLabels: 'Labels de entrada',
    conflict:
      'Uma versão mais recente foi salva. Copie as edições que quiser manter antes de carregá-la.',
    discard: 'Descartar rascunho e carregar a versão mais recente',
    preference: 'Preferência salva',
    switches:
      'As caixas de seleção definem suas preferências. O estado atual reflete as configurações salvas e as permissões do repositório.',
    effective: 'Estado atual',
    repositoryOff: 'Este repositório está desativado.',
    reviewsOff: 'A revisão de pull requests externos está desativada neste repositório.',
    fixed: 'Limite fixo de autores',
    noEligible: 'Nenhum autor elegível',
    coordinator:
      'Respostas registradas do coordenador retomam o trabalho mesmo com as respostas humanas desativadas.',
    enabled: 'Ativado',
    disabled: 'Desativado',
    original: 'Personalizações',
    repository: 'Repositório',
    empty: 'Adicione um repositório para configurá-lo.',
    triggers: 'Gatilhos do GitHub',
    instructions: 'Instruções do repositório',
    skill: 'Habilidade integrada',
    current: 'Complemento ativo',
    none: 'Nenhum',
    append:
      'Estas instruções vêm depois do prompt da fábrica. As regras de segurança e o formato da resposta continuam valendo. Apague o texto para remover o complemento.',
    addition: 'Instruções adicionais',
    label: 'Label de entrada além de factory',
    author: 'Vínculo do autor',
    all: 'Todos os autores elegíveis',
    history: 'Histórico de versões',
    restoreNote: 'Restaurar cria uma nova versão desta seção inteira para este repositório.',
    restore: 'Restaurar',
    defaults: 'Restaurar padrões da fábrica',
    save: 'Salvar alterações',
    saved: 'Salvo',
    queued: 'Avaliação solicitada. A versão anterior continua ativa até a aprovação.',
    evaluate: 'Salvar e avaliar',
    gate: 'Salvar ou restaurar os complementos dos agentes executa pnpm evals:check. A avaliação usa agentes reais e pode gerar custos.',
    states: {
      active: 'Ativa',
      previous: 'Anterior',
      pending: 'Aguardando avaliação',
      failed: 'Falha na avaliação',
      superseded: 'Substituída',
    },
    events: {
      issue_labeled:
        'Iniciar o trabalho quando uma issue recebe uma label de entrada ou abre com ela',
      issue_unlabeled: 'Cancelar o trabalho quando a última label de entrada é removida',
      issue_closed: 'Cancelar o trabalho quando a issue é fechada',
      issue_reopened: 'Registrar a reabertura de uma issue',
      issue_comment_created: 'Registrar um comentário na issue',
      answer: 'Retomar o trabalho após uma resposta confiável (consulta separada)',
      pull_request_comment_created: 'Processar comentários em um pull request',
      pull_request_review_submitted: 'Processar uma revisão enviada',
      pull_request_review_comment_created: 'Processar comentários no diff',
      pull_request_to_review:
        'Revisar pull requests elegíveis abertos, atualizados ou prontos para revisão',
      check_suite_completed: 'Registrar a conclusão de uma suíte de checks',
      check_run_completed: 'Registrar a conclusão de um check',
    },
  },
  layout: {
    loading: 'Carregando…',
    ownerName: 'dono',
    ownerRole: 'dono da fábrica',
    personTitle: 'Você entrou',
    personRole: (role: string) => `Seu papel neste painel: ${role}.`,
    signOut: 'Sair',
  },
  requests: {
    large: 'Pedido grande — propor etapas antes de começar',
    steps: 'Ver etapas',
    proposed: 'Proposta',
    pending: 'Aguardando criação',
    confirmSteps: 'Confirmar etapas e iniciar',
    retrySteps: 'Tentar novamente as etapas restantes',
    progress: (n: number, total: number) => `${n} de ${total} no ar`,
    filed: (n: number, total: number) => `${n} de ${total} issues criadas`,
    title: 'Pedidos',
    lede: 'Cada pedido, de quando você pede até estar no ar.',
    newRequest: 'Novo pedido',
    columnAbout: {
      needs_answer: 'A fábrica espera a sua resposta',
      queued: 'Esperando a vez',
      being_built: 'Agentes constroem, checam e revisam',
      with_engineering: 'Uma pessoa do time cuida',
      ready: 'Pronto, esperando uma versão',
      to_accept: 'No ar, esperando quem pediu',
      accepted: 'No ar e aceito',
      cancelled: 'Retirado ou fechado',
    },
    summary: (open: number, needYou: number) =>
      `${open} em aberto, ${needYou} ${needYou === 1 ? 'precisa' : 'precisam'} de você`,
    search: 'Buscar pedidos',
    inColumnShort: (days: number, hours: number) => (days > 0 ? `${days}d ${hours}h` : `${hours}h`),
    columns: {
      needs_answer: 'Precisa da sua resposta',
      queued: 'Na fila',
      being_built: 'Em construção',
      with_engineering: 'Com a engenharia',
      ready: 'Pronto, esperando uma versão',
      to_accept: 'Entregues, para aceitar',
      accepted: 'Aceitos',
      cancelled: 'Cancelada',
    },
    empty: 'Nada aqui.',
    olderLive: (n: number) => `Mostrar anteriores (${n})`,
    recentLive: 'Mostrar só os últimos 14 dias',
    noRequests: 'Nenhum pedido ainda. Crie um em Novo pedido.',
    inColumn: (days: number, hours: number) =>
      days > 0 ? `${days}d ${hours}h nesta coluna` : `${hours}h nesta coluna`,
    stalled: 'Parado: esperando uma pessoa há dois dias ou mais',
    notReviewed: (days: number) => `Sem revisão há ${days} dias`,
    queuePlace: (n: number) => `Número ${n} na fila`,
    withEngineering: 'Uma pessoa da engenharia está olhando.',
    mayTakeMoreRounds: 'Esse tipo de pedido costuma precisar de mais de uma rodada.',
    acceptLive: 'Aceitar',
    acceptedLive: (actor: string, when: string) => `Aceito por ${actor} em ${when}`,
    shippedUnrequested: 'Entregue sem pedido para aceitar: ninguém pediu isso neste quadro.',
    askChanges: 'Pedir alterações',
    changeNote: 'O que falta?',
    submitChanges: 'Enviar pedido',
    alreadyOpen: (n: number) =>
      `O pedido de alteração #${n} já está aberto. Sua nova mensagem não foi publicada.`,
    followUp: (n: number) => `Pedido de alteração #${n}`,
    publishedIn: (v: string) => `Publicado na versão ${v}`,
    inProductionSince: (v: string) => `Em produção desde a versão ${v}`,
    followUpOf: (n: string, v: string) => `Continuação de ${n}, publicado na versão ${v}`,
    followUpOfInProduction: (n: string, v: string) =>
      `Continuação de ${n}, em produção desde a versão ${v}`,
    beingOpened: 'sendo aberto',
    unconfirmed: 'ainda não confirmado pelo GitHub',
    checkAgain: 'Verificar de novo',
    notOpened: 'O GitHub não o abriu. Crie o pedido de novo.',
    answerNotPosted: 'Sua resposta vale, mas a issue ainda não foi avisada.',
    postAgain: 'Avisar a issue de novo',
    releaseCheckPassed: (tag: string, when: string) =>
      `Verificação da versão ${tag} aprovada ${when}`,
    openJourneys: 'Ver o que foi verificado',
    closeJourneys: 'Esconder o que foi verificado',
    question: 'A pergunta',
    automaticAnswer: (when: string) => `A fábrica poderá responder automaticamente após ${when}.`,
    answerLabel: 'Sua resposta',
    waiveDeletedTest: (path: string) =>
      `A remoção de ${path} é desejada: retirar o apontamento da revisão sobre ele`,
    changesAcceptance:
      'Esta resposta muda o que o trabalho deve fazer: a revisão avalia o trabalho por ela',
    send: 'Enviar resposta',
    answered: 'Resposta enviada. O trabalho continua.',
    priority: 'Prioridade',
    noPriority: 'Nenhuma',
    metrics: {
      title: 'Como os pedidos estão indo',
      period: 'Período',
      lastDays: (days: number) => `Últimos ${days} dias`,
      noData: 'Sem dados',
      requestToLive: 'Do pedido ao ar (mediana)',
      p90: (time: string) => `90% em até ${time}`,
      counts: (live: number, open: number) => `${live} no ar, ${open} ainda abertos`,
      waiting: 'Esperando por você (mediana)',
      ofTheTime: (share: string) => `${share} do tempo até o ar`,
      withoutPerson: 'No ar sem uma pessoa',
      accepted: 'Aceitos',
      changes: 'Alterações pedidas',
      unreviewed: 'Sem avaliação após 7 dias',
      sentBack: 'Devolvidos',
      cost: 'Custo por pedido',
      incomplete: 'Parte do trabalho não informou custo',
    },
    form: {
      title: 'Novo pedido',
      scrollHint: 'Role o formulário para baixo para ver os outros campos e o botão Criar pedido.',
      repository: 'Produto',
      kind: 'Tipo',
      kinds: {
        bug: 'Algo está quebrado',
        feature: 'Algo novo',
        performance: 'Algo está lento',
        documentation: 'Documentação',
        configuration: 'Configuração',
      },
      titleField: 'Título',
      description: 'Descrição',
      hintBug: 'Uma frase: o que está quebrado, e onde.',
      hintFeature:
        'Para que serve e, depois, os critérios de aceite: uma lista de coisas que dá para verificar.',
      hintOther: 'Algumas frases: o que deve mudar e por quê.',
      create: 'Criar pedido',
      noRepositories: 'Nenhum produto está aberto a pedidos ainda. Fale com o dono.',
      created: (n: number) => `Pedido #${n} criado.`,
    },
  },
  places: {
    requests: 'Pedidos',
    automations: 'Automações',
    trust: 'Confiança',
    history: 'Histórico',
    releaseCheck: 'Verificação de release',
    selfImprovement: 'Automelhoria',
    board: 'Engenharia',
    plans: 'Planos',
    repositories: 'Repositórios',
    inbox: 'Caixa de entrada',
    health: 'Saúde',
    agents: 'Agentes',
    setup: 'Configuração',
    code: 'Modo Código',
  },
  cockpit: {
    name: 'Cockpit',
    heading: 'Cockpit',
    lede: 'Uma linha por task. A coluna mostra em que estação ela está, e o grupo diz quem age a seguir.',
    views: { line: 'A linha', attention: 'Atenção', decisions: 'Decisões', projects: 'Projetos' },
    lanes: {
      queue: 'Fila',
      build: 'Build',
      checks: 'Checks',
      review: 'Review',
      merge: 'Merge',
      integrated: 'Integrada',
      released: 'Released',
    },
    states: {
      moving: 'andando',
      owner: 'espera você',
      factory: 'a fábrica cuida',
      queued: 'na fila',
      delivered: 'entregue',
    },
    defaultModel: 'modelo padrão',
    modelUnknown: 'modelo ainda não conhecido',
    now: {
      heading: 'Trabalhando agora',
      idle: 'Nenhum agente trabalhando agora.',
      factory: 'A fábrica',
    },
    crew: {
      heading: 'Equipe',
      change: 'trocar',
      ranWith: (model: string) => `últimas passagens rodaram em ${model}`,
      roles: {
        planner: 'Planeja',
        builder: 'Constrói',
        reviewer: 'Revisa',
        security: 'Segurança',
        merger: 'Mescla',
        lens: 'Lente',
      },
    },
    tree: { heading: 'Em aberto', empty: 'Nada aberto.' },
    stations: 'Estações',
    delivered: {
      heading: 'Entregas recentes',
      integrated: 'integrada',
      all: (count: number) => `todas as ${count} no quadro`,
    },
    recent: { heading: 'Últimas decisões', all: 'todas' },
    columns: { task: 'Task', now: 'O que acontece agora', cost: 'Custo' },
    filterBy: (lane: string) => `Mostrar só as tarefas em ${lane}`,
    filteredEmpty: 'Nenhuma tarefa corresponde a este filtro.',
    whoFilter: 'Mostrar as tarefas por quem age a seguir',
    whoAll: 'Todos',
    lanesShort: {
      queue: 'Fila',
      build: 'Build',
      checks: 'Checks',
      review: 'Review',
      merge: 'Merge',
      integrated: 'Integr.',
      released: 'Release',
    },
    sections: {
      owner: {
        title: 'Precisa de você',
        lede: 'Só você destrava.',
        empty: 'Nada espera por você.',
      },
      moving: {
        title: 'Trabalhando agora',
        lede: 'Um agente ou as verificações estão rodando.',
        empty: 'Nenhum agente trabalhando agora.',
      },
      factory: {
        title: 'A fábrica cuida',
        lede: 'Parou, e a fábrica roda de novo ou o coordinator decide.',
        empty: 'Nenhuma exceção aberta.',
      },
      queued: { title: 'Na fila', lede: 'Espera a vez de rodar.', empty: 'Fila vazia.' },
      delivered: { title: 'Entregues', lede: 'As mais recentes.', empty: 'Nada entregue ainda.' },
    },
    today: 'Hoje',
    queuedNoPlace: 'Aguarda na fila',
    stale: (error: string) => `A última leitura falhou (${error}). A lista mostra a última lida.`,
    waitsMerge: 'Aguarda a integração',
    offLine: 'Fora da linha',
    offLineHeading: (count: number) => `Fora da linha (${count})`,
    offLineLede:
      'Tasks que pararam: esperam uma resposta, foram entregues a uma pessoa ou falharam. Âmbar espera você; o resto a fábrica roda de novo ou o coordinator decide.',
    offLineEmpty: 'Nada parou.',
    emptyLane: 'vazia',
    more: (count: number) => `mais ${count} no quadro`,
    place: (position: number) => `${position}º na fila`,
    evaluating: (ago: string) => `Avaliando a configuração retida, iniciada ${ago}`,
    evaluationPlace: (position: number) =>
      `Aguarda a avaliação da configuração retida, ${position}º na fila`,
    mainRed: 'main vermelha',
    attempts: (count: number) => `${count} tentativas`,
    waitingOnBase: (branch: string, checks: number) =>
      `Espera a ${branch}: ${checks} ${checks === 1 ? 'check exigido falha' : 'checks exigidos falham'} lá também`,
    retry: {
      quota: 'O agente bateu no limite de uso',
      environment: 'O ambiente falhou',
      deploy: 'Um deploy interrompeu a execução',
      blocked: 'Bloqueada por uma issue aberta',
      base: 'A branch de integração está vermelha',
    },
    returned: {
      base_conflict: 'Devolvida: conflito com a branch de integração',
      ci_red: 'Devolvida: um check exigido falhou',
      base_fixed: 'Devolvida para mesclar a base corrigida',
      review: 'Devolvida por um review',
      other: 'Devolvida',
    },
    handledNoReason: 'Parada; o coordinator lê na próxima passada.',
    pulse: {
      owner: 'Esperam você',
      working: 'Trabalhando agora',
      queued: 'Na fila',
      lastHour: 'Entregues, última hora',
      last24Hours: 'Entregues, 24 horas',
      leadTime: 'Tempo mediano de entrega',
      noDelivery: 'nenhuma',
    },
    attention: {
      heading: (count: number) =>
        count === 0
          ? 'Nada espera por você'
          : count === 1
            ? '1 coisa espera por você'
            : `${count} coisas esperam por você`,
      lede: 'Aqui só conta o que você pode destravar. Falha que a fábrica já está resolvendo aparece abaixo e fica fora do número.',
      owner: 'Precisa de você',
      none: 'Nada espera por você',
      noneDetail: 'A fábrica segue sozinha.',
      open: {
        question: 'Responder',
        review: 'Revisar',
        handoff: 'Decidir',
        failed: 'Ver a falha',
        main_red: 'Ver a release',
      },
      pullRequest: 'Pull request',
      alerts: (count: number) => `Alertas de release (${count})`,
      alertsLede:
        'A branch padrão ficou vermelha depois destas releases. Uma linha por repositório, com a mais recente; cada uma tem um pull request de revert aberto.',
      releases: (count: number) => `${count} releases`,
      factory: (count: number) => `A fábrica está cuidando (${count})`,
      factoryLede:
        'Exceções com saída conhecida: run que se repete sozinha, base vermelha, trabalho devolvido.',
      factoryNone: 'Nenhuma exceção aberta.',
    },
    decisions: {
      heading: 'O que a fábrica decidiu',
      lede: 'Cada decisão do coordinator vira uma linha, com o motivo. A marca mostra onde você parou de ler.',
      firstVisit: 'As decisões mais recentes',
      unread: (count: number) =>
        count === 0 ? 'Nada novo desde a sua última visita' : `${count} desde a sua última visita`,
      readUntilHere: 'você tinha lido até aqui',
      all: 'Todas as decisões, com filtros',
    },
    projects: {
      heading: 'Projetos',
      lede: 'Cada repositório sozinho: o que está aberto e os indicadores no último dia medido.',
      nothingOpen: 'Nada aberto.',
      noMetrics: 'Nenhum indicador tem ponto para este repositório ainda.',
      usual: (value: string) => `usual ${value}`,
      outOfBand: 'Fora da faixa',
      costByRole: 'Custo por papel',
      costByRoleLede: 'Todos os repositórios juntos, sobre tudo o que foi registrado.',
      runs: (count: number) => `${count} passadas`,
      unpriced: (count: number) => `${count} sem custo informado`,
      columns: {
        first_review_approval: 'Primeira revisão',
        rework_rounds: 'Retrabalhos',
        minutes_to_delivery: 'Até a entrega',
        handoff_share: 'Para uma pessoa',
        cost_per_delivery: 'Custo',
      },
    },
  },
  menu: {
    setupNeedsAttention: (n: number) =>
      n === 1 ? '1 item da configuração pede atenção' : `${n} itens da configuração pedem atenção`,
    label: 'Menu',
    folded: 'Menu recolhido',
    main: 'Principal',
    show: 'Mostrar o menu',
    hide: 'Recolher o menu',
    newChat: 'Novo chat',
    searchChats: 'Buscar conversas',
    searchInChats: 'Buscar nas conversas',
    pinned: 'Fixados',
    recent: 'Recentes',
    chats: 'Conversas',
    noneFound: 'Nenhuma conversa encontrada',
    noneYet: 'Nenhuma conversa ainda',
    account: 'Conta',
    signOut: 'Sair',
    install: 'Instalar o app',
    installIos: 'Para instalar: toque em Compartilhar e depois em "Adicionar à Tela de Início".',
    groups: { operation: 'Operação', factory: 'Fábrica' },
  },
  chatRow: {
    name: 'Nome da conversa',
    options: (title) => `Opções de ${title}`,
    pin: 'Fixar',
    unpin: 'Desafixar',
    rename: 'Renomear',
    remove: 'Apagar',
    confirmRemove: (title) => `Apagar "${title}"?`,
  },
  statusBar: {
    label: 'Estado da fábrica',
    waiting: (count) => `${count} esperando você`,
    wrong: (count) => `${count} para olhar`,
    healthy: 'fábrica saudável',
    setupMissing: 'configuração incompleta',
    setupUnknown: 'configuração ainda não lida',
  },
  palette: {
    open: 'Buscar na fábrica',
    search: 'Buscar',
    key: 'Ctrl K',
    placeholder: 'Ir para um lugar, uma task ou uma conversa',
    empty: 'Nada com essas palavras.',
    places: 'Lugares',
    actions: 'Ações',
    tasks: 'Tasks',
    chats: 'Conversas',
    untitledChat: 'Conversa sem nome',
    goKey: (key: string) => `G depois ${key}`,
  },
  topBar: {
    part: 'Parte do app',
    openMenu: 'Abrir o menu',
    closeMenu: 'Fechar o menu',
    chat: 'Chat',
    work: 'Trabalho',
    guide: 'Guia',
    openGuide: (name) => `Abrir o ${name}`,
    closeGuide: (name) => `Fechar o ${name}`,
    lightTheme: 'Tema claro',
    darkTheme: 'Tema escuro',
    language: 'Idioma',
    switchLanguage: 'Switch to English',
    languageName: 'Português',
    where: 'Onde você está',
    working: (count) => `${count} trabalhando`,
    queued: (count) => `${count} na fila`,
    factoryNow: 'A fábrica agora',
  },
  work: {
    closeTask: 'Fechar a tarefa',
    board: 'Quadro',
    list: 'Lista',
    viewGroup: 'Visão',
    backToBoard: '← Engenharia',
    opened: 'Abriu a',
    issue: (n: number) => `issue #${n}`,
    startedNote: '. A fábrica começa a trabalhar nela em instantes.',
    waitsNote: '. Ela espera até você mandar começar.',
    emptyTitle: 'Nenhuma tarefa ainda',
    emptyPut: 'Coloque o rótulo',
    emptyAfter: 'em uma issue e ela aparece aqui. Primeira vez por aqui?',
    checkSetup: 'Veja a configuração',
    sheetTitle: 'Tarefa',
    sheetDescription: 'Detalhes da tarefa selecionada',
    openInFull: 'Abrir em tela cheia',
  },
  board: {
    nothingHere: 'Nada aqui.',
    stages: 'Etapas',
    mainRedAfterRelease: 'a main quebrou depois da versão',
    mainRed: 'main quebrada',
    changeSize: (added: number, removed: number, files: number) =>
      `${added} linhas adicionadas, ${removed} removidas, em ${files} ${files === 1 ? 'arquivo' : 'arquivos'}`,
    risk: { low: 'Risco: baixo', medium: 'Risco: médio', high: 'Risco: alto' },
    riskReasons: (reasons: string[]) => reasons.join('; '),
    waitingOnBase: (checks: string, branch: string) => `espera ${checks} passar em ${branch}`,
    returned: {
      base_conflict: 'Voltou: conflito com a base',
      ci_red: 'Voltou: a CI falhou',
      base_fixed: 'Voltou: trazendo a base corrigida',
      review: 'Voltou: mudanças pedidas',
      other: 'Voltou de Entregue',
    },
    returnedWhen: (label: string, when: string) => `${label}, ${when}`,
    merge: {
      merging: (n: number) => `${n} fazendo merge`,
      opening_pr: (n: number) => `${n} abrindo o PR`,
      waiting_for_checks: (n: number) => `${n} aguardando CI`,
      awaiting_merge: (n: number) => `${n} aguardando merge`,
    },
    queuePlace: (n: number) => `${n}ª na fila`,
    queueHeld: 'retida na fila',
    queueStalled: (why: string) => `Não começa: ${why}`,
    topRank: (n: number) => `${n}ª posição do top 10`,
    search: 'Buscar tarefas',
    windowGroup: 'Encerradas nos últimos',
    window: { 1: '24h', 3: '3d', 7: '7d', 30: '30d', all: 'Tudo' },
    repositoryFilter: 'Repositório',
    allRepositories: 'Todos os repositórios',
    orderLabel: 'Ordem',
    order: { newest: 'Mais novas', oldest: 'Mais antigas', cost: 'Maior custo' },
    summary: (active: number, needYou: number) =>
      `${active} ${active === 1 ? 'tarefa ativa' : 'tarefas ativas'}, ${needYou} ${needYou === 1 ? 'precisa' : 'precisam'} de você`,
    noMatch: 'Nenhuma tarefa combina com os filtros.',
    origin: {
      person: 'aberta por uma pessoa',
      factory: 'aberta pela fábrica',
      linear: 'do Linear',
    },
    checksPassed: (passed: number, total: number) => `verificações ${passed}/${total}`,
    ci: {
      running: (done: number, total: number) => `CI ${done}/${total}`,
      passed: 'CI passou',
      failed: (first: string, more: number) =>
        more > 0 ? `CI falhou: ${first} e mais ${more}` : `CI falhou: ${first}`,
    },
    restOfQueue: 'resto da fila',
    priority: (n: number) => `prioridade ${n}`,
    priorityBadge: (n: number) => `P${n}`,
    bug: 'bug',
    unblocks: (n: number) => `desbloqueia ${n}`,
    ready: 'pronta para construir',
    needsRefinement: (missing: string) =>
      missing ? `precisa de refinamento: ${missing}` : 'precisa de refinamento',
    blocked: (missing: string) => (missing ? `bloqueada: ${missing}` : 'bloqueada'),
    attempt: (n: number) => `tentativa ${n}`,
    leadTime: {
      on_track: 'No prazo',
      at_risk: 'Em risco',
      overdue: 'Estourado',
      running: (time: string, status: string) => `Tempo de entrega ${time}, ${status}`,
      delivered: (time: string, status: string) => `Entregue em ${time}, ${status}`,
    },
    steps: {
      planning: 'planejando',
      building: 'construindo',
      fixing: 'corrigindo achados',
      reviewing: 'revisando',
      securing: 'revisão de segurança',
      checks: 'verificações',
    },
    stepAttempt: (n: number) => `tentativa ${n}`,
    reviewRound: (n: number) => `rodada ${n}`,
    lastAgent: (who: string) => `por último: ${who}`,
    lastWorked: 'por último',
    tasks: 'Tarefas',
    task: 'Tarefa',
    repository: 'Repositório',
    stage: 'Etapa',
    cost: 'Custo',
    updated: 'Atualizada',
  },
  lanes: {
    needs_you: 'Precisa de você',
    todo: 'A fazer',
    building: 'Em construção',
    integrating: 'Integrando',
    awaiting_release: 'Aguardando release',
    released: 'Publicada',
    cancelled: 'Cancelada',
  },
  laneAbout: {
    needs_you: 'Parada até você decidir',
    todo: 'Esperando uma execução',
    building: 'Agente constrói, checa e revisa',
    integrating: 'Aprovada: pull request e CI',
    awaiting_release: 'Integrada, esperando a release',
    released: 'Numa release',
    cancelled: 'Issue fechada ou sem rótulo',
  },
  columns: {
    queued: 'Na fila',
    working: 'Em andamento',
    waiting: 'Esperando você',
    retrying: 'Vai tentar de novo',
    merge: 'Merge',
    review: 'Entregue',
    released: 'Publicada',
    resolved: 'Já resolvida',
    attention: 'Precisa de uma pessoa',
  },
  stages: {
    intake: 'Na fila',
    sandbox: 'Preparando o ambiente',
    plan: 'Planejando',
    build: 'Construindo',
    push: 'Enviando o código',
    verify: 'Rodando as verificações',
    review: 'Em revisão',
    waiting: 'Esperando você',
    merge: 'Em merge',
    pr: 'Abrindo o pull request',
    done: 'Pull request aberto',
    released: 'Publicada',
    handoff: 'Passada para uma pessoa',
    failed: 'Falhou',
    cancelled: 'Cancelada',
    alreadyResolved: 'Já resolvida',
    integrated: 'Integrada',
    waitingForChecks: 'Esperando a CI',
    awaitingMerge: 'Aprovada, aguardando merge',
    waitingForLimit: 'Esperando o limite',
    willRetry: 'Vai tentar de novo',
    waitingForIssue: 'Esperando outra issue',
    waitingForBase: 'Esperando a base passar',
    passed: 'Passou',
    checkFailed: 'Falhou',
  },
  time: {
    secondsAgo: (n: number) => `há ${n}s`,
    minutesAgo: (n: number) => `há ${n}min`,
    hoursAgo: (n: number) => `há ${n}h`,
    daysAgo: (n: number) => `há ${n}d`,
    runsNextPass: 'roda de novo na próxima passada',
    runsUnderMinute: 'roda de novo em menos de um minuto',
    runsInMinutes: (n: number) => `roda de novo em ${n}min`,
    runsInHours: (n: number) => `roda de novo em ${n}h`,
    runsInDays: (n: number) => `roda de novo em ${n}d`,
  },
  newJob: {
    chooseRepository: 'Escolha um repositório',
    open: 'Novo trabalho',
    title: 'Novo trabalho',
    description:
      'Abre uma issue no GitHub. Com \u201cComeçar agora\u201d a fábrica começa assim que ela é criada.',
    enableFirst: 'Primeiro, ative um repositório em Repositórios.',
    loading: 'Lendo os seus repositórios…',
    repository: 'Repositório',
    titleField: 'Título',
    bodyField: 'O que ele deve fazer, e como você vai saber que funcionou?',
    startNow: 'Começar agora',
    needsApproval: 'Exigir aprovação do proprietário antes do merge (needs-approval)',
    create: 'Criar trabalho',
    close: 'Fechar',
  },
  task: {
    tabs: {
      conversation: 'Conversa',
      label: 'Sobre esta tarefa',
      timeline: 'Linha do tempo',
      activity: 'Atividade',
      changes: 'Mudanças',
      hide: 'Esconder os detalhes',
      show: 'Mostrar os detalhes',
      runs: 'Execuções',
      evidence: 'Evidências',
      reviews: 'Revisões',
    },
    loading: 'Carregando…',
    notFound: {
      title: (id: number) => `Tarefa #${id} não encontrada`,
      body: 'Ela pode ter sido removida, ou o link é antigo ou foi digitado errado.',
      back: 'Voltar à caixa de entrada',
    },
    attempts: (n: number) => `${n} de 3 tentativas`,
    preRelease: (tag: string) => `Pré-lançamento ${tag}`,
    release: (tag: string) => `Lançamento ${tag}`,
    pullRequest: 'Pull request',
    traceSession: 'Sessão no LoopTrace',
    questions: 'Perguntas',
    replyHint: 'Responda em um comentário na issue, como alguém com permissão de escrita.',
    answered: (by: string, answer: string) => `${by} respondeu: ${answer}`,
    ciChecks: 'Checks do GitHub',
    ciState: { running: 'em andamento', passed: 'passou', failed: 'falhou' },
    deliveries: 'Entregas',
    deliveryRelease: 'Lançamento',
    deliveryPreRelease: 'Pré-lançamento',
    issueClosedAtRelease: 'Issue fechada no lançamento',
    issueUpdateFailed: 'Falha ao atualizar a issue',
    issueCommentPosted: 'Comentário publicado na issue',
    deliveryMeta: (sha: string, actor: string, when: string) => `em ${sha} por ${actor}, ${when}`,
    timeline: 'Linha do tempo',
    timelineView: {
      where: 'Para onde foi o tempo',
      groups: {
        queue: 'Na fila',
        agent: 'Agentes',
        integration: 'Integração',
        person: 'Esperando uma pessoa',
      },
      sofar: (time: string) => `${time} até agora`,
    },
    transcript: 'O que os agentes fizeram',
    executions: 'Execuções',
    role: 'Papel',
    model: 'Modelo',
    notRecorded: 'não registrado',
    tokens: 'Tokens (entrada / saída)',
    agent: 'Agente',
    attempt: 'Tentativa',
    cost: 'Custo',
    time: 'Tempo',
    result: 'Resultado',
    notReported: 'não informado',
    seconds: (n: string) => `${n} s`,
    outOfQuota: 'sem cota',
    finished: 'terminou',
    failed: 'falhou',
    artifacts: 'Arquivos que a verificação gerou (guardados pelo mesmo prazo das transcrições)',
    artifactSize: (kib: number) => `${kib} KiB`,
    artifactOmitted: (reason: string) => `Não guardado: ${reason}`,
    evidence: 'Evidências',
    noChecks: 'Nenhuma verificação rodou ainda.',
    noChecksAsked:
      'Nenhuma verificação rodou: o agente parou para perguntar antes que o trabalho fosse verificado. As verificações rodam depois da sua resposta.',
    evidenceMeta: (sha: string, exit: number, secs: string) =>
      `em ${sha}, saída ${exit}, ${secs} s`,
    testProof: 'Prova dos testes',
    testProofOutcome: {
      proven: 'Provado: os testes falham na base',
      unproven: 'Não provado: os testes passam sem a mudança',
      no_tests: 'Nenhum arquivo de teste mudou',
      not_run: 'Não executado',
    },
    testProofMeta: (sha: string, files: number) => `em ${sha}, ${files} arquivos de teste`,
    output: 'Saída',
    reviews: 'Revisões',
    securityReviews: 'Revisão de segurança',
    noSecurityReview: 'Nenhuma revisão de segurança foi registrada para esta tarefa.',
    securityLine: (round: number, verdict: string, outcome: string) =>
      `Rodada ${round}: ${verdict}, ${outcome}`,
    notReviewed: 'Ainda não foi revisada.',
    reviewLine: (round: number, verdict: string) => `Tentativa ${round}: ${verdict}`,
    reviewedOn: (reviewer: string, sha: string) => `${reviewer} em ${sha}`,
    failedChecks: 'Verificações que falharam',
    failedCheckMeta: (exit: number) => `saída ${exit}`,
    failedCheckTimedOut: 'parou no limite de tempo',
    failedCheckNext: {
      waiting:
        'Próximo passo: responda à pergunta abaixo. As verificações rodam de novo no que o agente fizer depois.',
      handoff:
        'Próximo passo: a fábrica parou com esta verificação vermelha. Decida com as ações acima.',
      failed:
        'Próximo passo: a execução terminou com esta verificação vermelha. Tente de novo ou mude a issue.',
    },
    openEvidence: 'Ver todas as verificações em Evidências',
  },
  conversation: {
    goesTo: (role) => `suas mensagens vão para o ${role}, não para este agente`,
    passMissing: 'Os passos dessa passagem não foram guardados, então a conversa abre no começo.',
    heading: 'Conversa',
    mode: 'Como falar',
    ask: 'Perguntar',
    guide: 'Orientar',
    askHelp: 'O agente só lê e responde. Nada do que ele fizer é mantido.',
    guideHelp:
      'O agente trabalha no que você escrever, e as verificações e a revisão rodam no resultado.',
    guideRefused: {
      not_guidable:
        'Só dá para orientar o agente de uma tarefa concluída ou entregue a uma pessoa: pergunte, ou responda à pergunta dele.',
      ended:
        'Esta tarefa terminou, então não sobrou trabalho dela para orientar: pergunte sobre ela, ou abra um novo trabalho.',
      merged:
        'Este trabalho já foi integrado, então orientar o agente mudaria o que foi entregue: pergunte, ou abra um novo trabalho.',
      no_branch:
        'A tarefa não tem branch no GitHub para continuar: pergunte, ou tente a tarefa de novo.',
      running: 'O agente desta tarefa está trabalhando: espere ele parar, depois escreva para ele.',
      merging:
        'O revisor aprovou este trabalho e a fábrica está fazendo o merge agora: espere até ele ser entregue.',
    },
    label: 'Sua mensagem para o agente',
    placeholder: 'O que você quer saber, ou mudar?',
    send: 'Enviar',
    sent: 'Enviada.',
    you: 'Você',
    agent: 'Agente',
    pending: 'Esperando o agente ler…',
    failed: (reason: string) => `Não entregue: ${reason}`,
    guided: 'Enviada ao agente como uma mudança. A tarefa roda de novo.',
    runningHelp:
      'O agente está trabalhando. Ele lê sua mensagem enquanto trabalha e responde na transcrição.',
    stopsStep:
      'Este agente é o Codex: uma mensagem interrompe o passo em andamento e continua a mesma sessão com as suas palavras.',
    cost: (usd: string) => `custo ${usd}`,
    context: (title: string, issue: number, repository: string) =>
      `Uma mensagem do dono para o agente que trabalhou em "${title}" (issue #${issue} de ${repository}).`,
    terminal: {
      open: 'Abrir no terminal',
      warning:
        'Isto abre a própria CLI do agente na sessão que ele deixou, em um sandbox. Nada do que você mudar ali é commitado ou enviado. Termina quando você fecha, após 15 minutos sem uma tecla, ou após duas horas.',
      back: 'Voltar ao chat',
      connecting: 'Abrindo o terminal…',
      ended: (reason: string) => `O terminal terminou (${reason}).`,
      dropped: 'O terminal terminou: a conexão com o servidor fechou.',
      failed: (reason: string) => `O terminal não abriu: ${reason}`,
      label: 'Terminal do agente',
      noSession: 'O agente não guardou uma sessão para abrir.',
    },
  },
  thread: {
    tabs: 'Agentes',
    empty: 'Nada foi dito ou feito ainda.',
    waitingFirst: 'Esperando o primeiro passo do agente…',
    closed: (stage: string) => `O agente não recebe mensagens enquanto a tarefa está em ${stage}.`,
    recipient:
      'Sua mensagem vai para o agente de que a tarefa depende, qualquer que seja a aba aberta.',
    summary: (c: {
      read?: number
      search?: number
      edit?: number
      command?: number
      other?: number
    }) =>
      (
        [
          ['read', 'leu', 'arquivo', 'arquivos'],
          ['search', 'buscou', 'vez', 'vezes'],
          ['edit', 'editou', 'arquivo', 'arquivos'],
          ['command', 'rodou', 'comando', 'comandos'],
        ] as const
      )
        .map(([k, verb, one, many]) => (c[k] ? `${verb} ${c[k]} ${c[k] === 1 ? one : many}` : ''))
        .concat(c.other ? `${c.other} ${c.other === 1 ? 'outro passo' : 'outros passos'}` : '')
        .filter(Boolean)
        .join(', '),
    failedSteps: (n: number) => `${n} ${n === 1 ? 'falhou' : 'falharam'}`,
    worked: (time: string) => `trabalhou por ${time}`,
    pass: (who: string, engine: string | null) =>
      engine ? `${who} começou com ${engine}` : `${who} começou`,
    doing: (what: string, time: string) => `${what}, ${time}`,
    working: 'trabalhando',
    running: (tool: string, target: string) =>
      target ? `rodando ${tool} ${target}` : `rodando ${tool}`,
    openSteps: 'Mostrar os passos',
    closeSteps: 'Esconder os passos',
  },
  changes: {
    title: 'Mudanças',
    show: 'Mostrar as mudanças',
    showHelp: 'Lê o pull request no GitHub.',
    loading: 'Lendo o pull request…',
    none: 'Esta task ainda não tem pull request, então não há mudança para mostrar.',
    empty: 'O pull request não muda nenhum arquivo.',
    truncated: (n: number) =>
      `Mostrando os primeiros ${n} arquivos. O pull request muda mais: leia o resto no GitHub.`,
    retry: 'Tentar de novo',
    failed: (why: string) => `Não foi possível ler a mudança: ${why}`,
    onGithub: 'Abrir no GitHub',
    noPatch: 'Sem texto para mostrar neste arquivo: ele é binário ou grande demais.',
    status: { added: 'novo', removed: 'removido', modified: 'modificado', renamed: 'renomeado' },
    renamedFrom: (path: string) => `(era ${path})`,
    addNote: (line: number) => `Adicionar nota na linha ${line}`,
    notePlaceholder: 'O que deve mudar aqui?',
    noteContext: (path: string, line: number, title: string) =>
      `Uma nota para o agente sobre a linha ${line} de ${path}, na mudança de "${title}".`,
    saveNote: 'Adicionar nota',
    cancel: 'Cancelar',
    notes: (n: number) => (n === 1 ? '1 nota' : `${n} notas`),
    lineOf: (path: string, line: number) => `${path}:${line}`,
    deleteNote: (path: string, line: number) => `Apagar a nota de ${path} linha ${line}`,
    review: 'Revisar e enviar',
    reviewLabel: 'O que o agente vai receber',
    reviewHelp: 'Edite à vontade. Nada é enviado até você apertar Devolver.',
    copy: 'Copiar notas',
    copied: 'Notas copiadas.',
    copyFailed: 'Este navegador não copiou as notas.',
    discard: 'Descartar todas',
    confirmDiscard: (n: number) => (n === 1 ? 'Descartar a nota?' : `Descartar as ${n} notas?`),
    cannotSend: 'Esta task não pode ser devolvida agora, então as notas ficam aqui.',
    overLimit: (n: number) => `${n} caracteres acima do limite de 4000. Encurte o texto.`,
    notKept: 'Este navegador não guarda notas: elas se perdem se você sair da página.',
  },
  taskActions: {
    title: 'Ações',
    heading: 'O que você quer fazer?',
    waitingForChecks:
      'O GitHub une este pull request assim que as verificações exigidas do repositório passarem, e a fábrica termina a integração depois. Uma verificação que falhar devolve o trabalho ao agente.',
    waitingForMerge:
      'Este repositório faz o próprio merge: o pull request está aberto e pronto, e a fábrica não faz merge, promoção nem tag. Quando alguém fizer o merge, a tarefa é integrada e a issue fechada. Uma verificação exigida que falhar devolve o trabalho ao agente.',
    waitingOnBase: (checks: string, branch: string) =>
      `Esta tarefa espera ${checks} passar na branch de integração ${branch}: as verificações que ela falhou falham lá também, então não são dela. A fábrica segue quando a branch passar.`,
    releaseWaitBefore: 'O pull request do lançamento',
    releaseWaitAfter: (checks: string) =>
      `espera as verificações exigidas da branch de lançamento: ${checks}. O GitHub o une assim que passarem, e a fábrica termina o lançamento depois. Uma verificação que falhar interrompe o lançamento, e o motivo aparece aqui.`,
    releaseRefused: (reason: string) => `O último lançamento não aconteceu: ${reason}.`,
    approve: 'Aprovar esta versão',
    approved: 'Aprovada',
    approvedMessage: 'Aprovada nesta versão.',
    handoffHelp:
      'Aprovar leva esta versão para a branch de integração: a fábrica marca o pull request como pronto e faz o merge dele lá. Não faz lançamento; o trem de lançamento ou uma pessoa lança depois. “Fazer merge da branch de integração” só traz a branch de integração para a branch desta tarefa: também não faz o merge do pull request.',
    versionBump: 'Aumento da versão',
    patch: 'correção',
    minor: 'pequena novidade',
    major: 'grande mudança',
    release: 'Lançar',
    confirmRelease:
      'Levar a branch de pré-lançamento para a branch principal e publicar um lançamento? Tudo o que está na branch de pré-lançamento vai junto. Isto não pode ser desfeito por aqui.',
    released: 'Lançado.',
    releaseWaits: (checks: string) =>
      `O lançamento espera as verificações da branch de lançamento (${checks}): o GitHub o une assim que passarem.`,
    retry: 'Tentar de novo',
    confirmRetry: 'Recomeçar do zero? A branch e o pull request dela serão apagados.',
    retried: 'Recomeçou.',
    askChanges: 'Pedir mudanças',
    changesPlaceholder: 'O que deve mudar? O agente continua a partir da branch que ele enviou.',
    sendBack: 'Devolver',
    waiveAcceptance: (id: string, statement: string) =>
      `Aceitar o trabalho sem ${id}: ${statement}`,
    sentBack: 'Devolvido ao agente.',
    sendBackWaiting: 'Uma devolução espera a execução começar. Retire-a para corrigir a nota.',
    withdraw: 'Retirar devolução',
    confirmWithdraw: 'Retirar esta devolução? A execução não começa e a tarefa volta.',
    mergeBase: 'Fazer merge da branch de integração',
    mergeBaseHelp:
      'Faz o merge da branch de integração na branch da tarefa. A fábrica faz o merge e um conflito vai para o agente de merge, não para o construtor.',
    confirmMergeBase: 'Fazer merge da branch de integração na branch desta tarefa?',
    mergeBaseQueued: 'Merge da branch de integração na fila.',
    withdrawn: 'Devolução retirada.',
    changesContext: (title: string, n: number, repository: string) =>
      `Pull request da issue "${title}" (#${n}) em ${repository}`,
    resolvedAnotherWay: 'Resolvida de outro jeito',
    resolvePlaceholder:
      'Onde foi resolvida? Um pull request que você fez à mão, ou as issues em que ela foi dividida.',
    resolveContext: (title: string, n: number, repository: string) =>
      `A fábrica não conseguiu entregar a issue "${title}" (#${n}) em ${repository}`,
    markResolved: 'Marcar como resolvida',
    resolvedMessage: 'Marcada como entregue de outro jeito.',
    cancelTask: 'Não será feita',
    cancelPlaceholder:
      'Por que não será feita? A tarefa é cancelada e o pull request em rascunho é fechado.',
    confirmCancel: 'Cancelar a tarefa',
    cancelledMessage: 'Tarefa cancelada: não será feita.',
  },
  transcript: {
    waitingFirst: 'Esperando o primeiro passo do agente…',
    none: 'Nenhum passo foi registrado para esta tarefa.',
    builder: 'Construtor',
    reviewer: 'Revisor',
    merger: 'Mesclador',
  },
  retryWaiting: {
    button: 'Refazer as tarefas que esperavam a conta',
    none: 'Nenhuma tarefa estava esperando.',
    started: (n: number) => `${n} ${n === 1 ? 'tarefa começou' : 'tarefas começaram'} de novo.`,
  },
  doctor: {
    title: 'Saúde do repositório',
    blocked: 'Bloqueado',
    warn: 'Atenção',
    unknown: 'Não deu para ler',
    fix: 'Corrigir',
    fixing: 'Corrigindo…',
    open: 'Abrir',
    checkAgain: 'Verificar de novo',
    checking: 'Verificando…',
    ready: (when: string) => `Este repositório está pronto. Verificado ${when}.`,
    repair: 'Como resolver:',
    groups: { operation: 'Operação', codebase: 'Código' },
    passing: (n: number, m: number) => `${n} de ${m} em ordem`,
    loading: 'Lendo o repositório…',
    unprovenLine: (names: string) => `Estas verificações ainda não foram provadas: ${names}.`,
    allProven: 'Todas as verificações salvas já foram provadas.',
    prove: 'Provar estas verificações',
    verifyChecks: 'Rodar todas as verificações sem salvar',
    proofReplaced: 'A prova foi substituída. Rode as verificações novamente.',
    proving: 'Provando…',
    passed: 'Passou',
    failed: 'Falhou',
    tooSlow: 'Lenta demais',
    seconds: (n: string) => `${n} s`,
    proofFailed: (reason: string) => `A prova não pôde rodar: ${reason}`,
    integrationUnprovenLine: (names: string) =>
      `Estes checks de integração ainda não foram provados: ${names}.`,
    integrationAllProven: 'Todos os checks de integração salvos já foram provados.',
    proveIntegration: 'Provar estes checks de integração',
    setupLine:
      'Rodadas antes, para que os checks de integração encontrem o projeto instalado. Não são salvas e não decidem nada:',
    say: {
      unknown: {
        cause: (v) =>
          `Não sei: ${tried(v)} falhou (${failure(v)}). Nada é dado como certo sem ter sido lido.`,
        repair: () => 'Verifique de novo daqui a pouco.',
      },
      unknown_unanswered: {
        cause: (v) =>
          `Não sei: ${tried(v)} falhou (o GitHub deixou isso de fora da resposta). Nada é dado como certo sem ter sido lido.`,
        repair: () => 'Verifique de novo daqui a pouco.',
      },
      issues_off: {
        cause: (v) =>
          `As Issues estão desligadas em ${v.repo}, então ninguém consegue pedir trabalho à fábrica ali.`,
        repair: () =>
          'Ligue as Issues em Settings, General, Features. Um fork começa com as Issues desligadas. Se você não pode mudar as configurações, peça a um administrador do repositório.',
      },
      app_unreachable: {
        cause: (v) => `O GitHub App não alcança ${v.repo}.`,
        repair: () =>
          'Adicione o repositório à instalação do App, na página da conta que é dona dele.',
      },
      app_lacks: {
        cause: (v) => `Falta à instalação do GitHub App em ${v.repo}: ${v.lacking}.`,
        repair: () =>
          'Aceite as permissões que o App pede na página da instalação; o GitHub mostra o pedido lá.',
      },
      app_events: {
        cause: (v) =>
          `O App não assina ${v.missing}, então o GitHub nunca avisa a fábrica quando isso acontece.`,
        repair: (v) =>
          v.owner
            ? `Ligue os eventos que faltam em "Subscribe to events", nas configurações do App. A página só abre se você estiver logado no GitHub como ${v.owner}, a conta dona do App.`
            : 'Ligue os eventos que faltam em "Subscribe to events", nas configurações do App.',
      },
      branches_missing: {
        cause: (v) => `${v.repo} não tem a branch ${v.missing}.`,
        repair: (v) =>
          v.release
            ? `Restaure a branch de release ${v.release} no GitHub ou escolha uma branch de release existente nas configurações.`
            : 'A fábrica consegue criar o que falta a partir da branch de release.',
      },
      label_missing: {
        cause: (v) => `Labels ausentes em ${v.repo}: ${v.missing ?? 'factory'}.`,
        repair: () => 'A fábrica consegue criar os labels ausentes.',
      },
      auto_merge_off: {
        cause: (v) =>
          `${v.integration} exige checks, então a fábrica espera por eles com o auto-merge, e ${v.repo} está com ${settingsOff(v).join(', ')} desligado.`,
        repair: (v) => `Ligue ${settingsOff(v).join(' e ')} em Settings, General, Pull Requests.`,
      },
      merge_queue: {
        cause: (v) =>
          `${v.queued} faz merge por uma merge queue, e a fábrica não coloca pull requests na fila: ela nunca liga o auto-merge nem faz o merge ali, então se recusa a integrar ou promover para essa branch, com o motivo, e deixa o pull request aberto.`,
        repair: (v) =>
          `Faça o merge dos pull requests da fábrica em ${v.branches} pela fila, ou remova a merge queue do ruleset de ${v.branches}.`,
      },
      ci_silent: {
        cause: (v) =>
          `${v.integration} exige ${v.silent}, que não apareceu em nenhum dos ${v.commits} commits e pull requests mais recentes: um workflow está desativado, ou nada o dispara.`,
        repair: (v) =>
          `Abra a aba Actions: reative um workflow que o GitHub desligou por inatividade, ou faça o workflow rodar em pull requests para ${v.integration}.`,
      },
      checks_alone: {
        cause: (v) =>
          `${v.integration} exige ${v.alone}, e nenhum check da fábrica tem esse nome: a fábrica só saberia de uma falha pelo CI, depois de os próprios checks passarem.`,
        repair: () =>
          'Adicione um check que rode o mesmo comando aos checks do repositório no painel, ou ao .factory/setup.json.',
      },
      tag_no_version: {
        cause: (v) =>
          `tag: ${v.workflow} roda quando uma tag é criada, e o package.json em ${v.ref} não tem versão para comparar com a próxima tag.`,
        repair: () =>
          'Antes de promover, ponha no package.json a versão que a release vai ter, ou publique com changesets.',
      },
      tag_mismatch: {
        cause: (v) =>
          `tag: ${v.workflow} roda quando uma tag é criada, e o package.json em ${v.ref} está em ${v.version}, enquanto a próxima tag seria ${v.next}: o que o workflow publica não teria a versão da tag.`,
        repair: () =>
          'Antes de promover, ponha no package.json a versão que a release vai ter, ou publique com changesets.',
      },
      recipe_problem: {
        cause: (v) => {
          const why = RECIPE_WHY[v.kind ?? '']
          return why
            ? `${v.repo}: ${v.path} na branch padrão não pode ser usado: ${why(v)}`
            : (v.problem ?? '')
        },
        repair: () =>
          'Corrija o .factory/setup.json na branch padrão: uma execução para pelo mesmo motivo.',
      },
      recipe_pending: {
        cause: (v) =>
          `A receita pede ${v.pending}, que o sandbox só alcança depois que você aprovar.`,
        repair: () => 'Aprove os domínios na página do repositório, no painel.',
      },
      sandbox_refused: {
        cause: (v) =>
          `O provedor de sandbox recusou a última execução deste repositório (tarefa ${v.taskId}, ${v.at}): ${v.error}${v.up ? ` ${v.up} de ${v.limit} sandboxes estão ativos, ${v.atWork} com dono trabalhando.` : ''}`,
        repair: (v) =>
          SANDBOX_TEMPLATE_MISSING.test(v.error ?? '')
            ? 'Construa o template do sandbox: pnpm e2b:template. A tarefa tenta de novo sozinha quando o provedor o tiver.'
            : 'Ponha crédito no provedor de sandbox, ou corrija a chave dele no servidor. A tarefa tenta de novo sozinha quando o provedor aceitar.',
      },
      sandbox_image_missing: {
        cause: (v) =>
          `Este repositório usa a imagem de sandbox ${v.image}, e a conta do provedor ${v.provider} não tem o template dela, então uma execução não consegue começar.`,
        repair: (v) =>
          v.image === 'default'
            ? v.provider === 'e2b'
              ? 'Construa o template: pnpm e2b:template. As tarefas tentam de novo sozinhas quando o provedor o tiver.'
              : 'Construa a imagem padrão no provedor de sandbox. As tarefas tentam de novo sozinhas quando o provedor a tiver.'
            : v.provider === 'e2b'
              ? `Construa o template: pnpm e2b:template --${v.image}. Ou escolha a imagem padrão na página do repositório.`
              : 'Escolha a imagem padrão na página do repositório, ou construa a imagem no provedor de sandbox.',
      },
      ...openRouterSentences({
        openrouter_low: {
          cause: (v) =>
            `O saldo da OpenRouter é de US$ ${v.remaining}, abaixo do mínimo de US$ ${v.minimum}.`,
          repair: () => 'Adicione crédito à conta da OpenRouter.',
        },
        openrouter_limit: {
          cause: (v) =>
            `A chave da OpenRouter tem US$ ${v.remaining} disponíveis, abaixo do mínimo de US$ ${v.minimum}.`,
          repair: () => 'Confira o limite de gastos desta chave.',
        },
        openrouter_model: {
          cause: (v) =>
            `A OpenRouter não lista o modelo configurado para os assistentes (${v.model}).`,
          repair: () => 'Escolha um modelo disponível nas configurações do servidor.',
        },
        openrouter_unknown: {
          cause: (v) => `Não foi possível verificar a OpenRouter usando ${v.tried}.`,
          repair: () => 'Confira a chave de API e as permissões de leitura e tente novamente.',
        },
      }),
      ok_openrouter: {
        cause: () =>
          `A OpenRouter tem crédito suficiente e lista os modelos configurados para os assistentes.`,
        repair: () => '',
      },
      ok_openrouter_unused: {
        cause: () => `Nenhum assistente do painel usa a OpenRouter.`,
        repair: () => '',
      },
      looptrace_other_version: {
        cause: (v) =>
          `O LoopTrace atrás do Console é ${v.version} (${v.gitSha}), e o contrato da fábrica é conferido com a cópia gravada de ${v.recordedVersion} (${v.recordedSha}).${v.ready === 'no' ? ' Ele não está pronto.' : ''}`,
        repair: () =>
          'Grave de novo o documento OpenAPI do LoopTrace da versão que o Console serve, e confira as rotas da fábrica com ele.',
      },
      looptrace_not_ready: {
        cause: (v) =>
          `O LoopTrace atrás do Console é ${v.version} (${v.gitSha}), a versão gravada, e respondeu que não está pronto.`,
        repair: () =>
          'Verifique o LoopTrace atrás do Console; traces e juízes esperam até ele ficar pronto.',
      },
      ok_looptrace: {
        cause: (v) =>
          `O LoopTrace atrás do Console é ${v.version} (${v.gitSha}), está pronto e na versão gravada ${v.recordedVersion} (${v.recordedSha}).`,
        repair: () => '',
      },
      ok_looptrace_off: {
        cause: () => 'A fábrica não envia ao LoopTrace.',
        repair: () => '',
      },
      ok_trust: {
        cause: (v) => `A camada de confiança atrás do Console respondeu como a build ${v.build}.`,
        repair: () => '',
      },
      ok_trust_off: {
        cause: () => 'A fábrica não chama a camada de confiança.',
        repair: () => '',
      },
      ok_trust_events: {
        cause: (v) =>
          `A camada de confiança registrou estes eventos de aplicação de política no último dia, por política: ${v.counts}.`,
        repair: () => '',
      },
      ok_trust_events_none: {
        cause: () =>
          'A camada de confiança não registrou nenhum evento de aplicação de política no último dia.',
        repair: () => '',
      },
      ok_trust_events_off: {
        cause: () =>
          'A fábrica não relata eventos de aplicação de política: a camada de confiança está desligada.',
        repair: () => '',
      },
      trust_guard_failed: {
        cause: (v) =>
          `A guarda da camada de confiança não respondeu em ${v.at} (${v.error}), então o texto que a fábrica ia publicar não foi postado.`,
        repair: () =>
          'Verifique a camada de confiança atrás do Console e a sua chave; a etapa que queria postar é tentada de novo.',
      },
      ok_trust_guard: {
        cause: () =>
          'A guarda da camada de confiança respondeu a todas as postagens do último dia.',
        repair: () => '',
      },
      ok_trust_guard_off: {
        cause: () =>
          'A fábrica publica sem a guarda da camada de confiança: a camada de confiança está desligada.',
        repair: () => '',
      },
      security_model_missing: {
        cause: () => 'A última revisão de segurança não tem modelo registrado.',
        repair: () =>
          'Escolha um modelo de segurança disponível na página Agentes e execute a revisão novamente.',
      },
      provider_checks_failed: {
        cause: (v) =>
          `Os checks passaram em ${v.passedOn} e falharam em ${v.provider}: ${v.checks}. Uma execução em ${v.provider} falhará do mesmo jeito.`,
        repair: (v) =>
          `Faça a receita passar em ${v.provider} (o toolchain, ou um check que depende do provedor), ou rode a fábrica em ${v.passedOn}; depois prove os checks de novo.`,
      },
      provider_checks_untried: {
        cause: (v) =>
          v.passedOn
            ? `Os checks passaram em ${v.passedOn} e nunca foram provados em ${v.providers}; não se sabe se uma execução lá passa.`
            : `Os checks não passaram em nenhum provedor de sandbox (não provados em ${v.providers}).`,
        repair: (v) => `Prove os checks do repositório com a fábrica rodando em ${v.providers}.`,
      },
      agent_guide_missing: {
        cause: (v) =>
          `${v.repo} não tem AGENTS.md nem CLAUDE.md em ${v.ref}, então um agente começa sem saber os comandos nem as convenções.`,
        repair: () =>
          'Adicione um AGENTS.md na raiz com os comandos de build e teste, a estrutura e as convenções.',
      },
      lockfile_missing: {
        cause: (v) =>
          `${v.repo} tem package.json em ${v.ref} e nenhum lockfile ao lado, então a instalação no sandbox não é reproduzível.`,
        repair: () =>
          'Faça commit do lockfile do gerenciador de pacotes (pnpm-lock.yaml, package-lock.json, yarn.lock ou bun.lockb).',
      },
      test_entry_missing: {
        cause: (v) =>
          `${v.repo} não tem checks salvos, a receita não declara nenhum e o package.json em ${v.ref} não tem script test, então o check padrão npm test não tem o que rodar.`,
        repair: () =>
          'Adicione um script "test" ao package.json, ou salve os checks no painel ou em .factory/setup.json.',
      },
      ok_agent_guide: {
        cause: (v) => `${v.file} em ${v.ref} dá ao agente o guia do repositório.`,
        repair: () => '',
      },
      ok_lockfile: {
        cause: (v) => `${v.file} está ao lado do package.json em ${v.ref}.`,
        repair: () => '',
      },
      ok_test_entry: {
        cause: (v) => `Os checks vêm de ${v.source}.`,
        repair: () => '',
      },
      ok_not_applicable: {
        cause: (v) =>
          `Não se aplica: ${v.repo} não tem package.json, go.work nem go.mod em ${v.ref}.`,
        repair: () => '',
      },
      watch_monitor_failed: {
        cause: (v) =>
          `Um monitor do LoopTrace de uma observação de configuração aberta não conseguiu entregar sua quebra à fábrica (${v.monitor}). Suas últimas entregas: ${v.deliveries}.`,
        repair: () =>
          'Confira se o LoopTrace alcança o webhook indicado por FACTORY_LOOPTRACE_WEBHOOK_URL e se FACTORY_LOOPTRACE_WEBHOOK_KEY é a chave com que o monitor foi criado. A medição de cada hora ainda lê os traces em quebra de cada monitor, então uma quebra registrada ali abre o revert.',
      },
      ok_watch_monitor: {
        cause: (v) =>
          `As últimas entregas dos monitores do LoopTrace das observações abertas: ${v.deliveries}.`,
        repair: () => '',
      },
      ok_watch_monitor_none: {
        cause: (v) =>
          `Nenhuma observação de configuração aberta de ${v.repo} tem monitor do LoopTrace.`,
        repair: () => '',
      },
      ok_go_module: {
        cause: (v) =>
          `${v.file} em ${v.ref} faz de ${v.repo} um repositório Go: a imagem de sandbox Go tem Go, task e golangci-lint para ele, e o go.sum fixa os módulos dele, não um lockfile.`,
        repair: () => '',
      },
      ok_security_model: {
        cause: (v) => `A última revisão de segurança usou ${v.model}.`,
        repair: () => '',
      },
      ok_no_security_pass: {
        cause: () => 'Ainda não houve revisão de segurança.',
        repair: () => '',
      },
      ok_provider_checks: {
        cause: (v) => `Os checks passaram em ${v.providers}.`,
        repair: () => '',
      },
      go_image_needed: {
        cause: (v) =>
          `${v.file} em ${v.ref} faz de ${v.repo} um repositório Go, e a imagem de sandbox dele é ${v.image}, que não tem o toolchain Go, então os testes e linters dele não rodam.`,
        repair: () => 'Escolha a imagem Go na página do repositório.',
      },
      ok_issues: { cause: () => 'As Issues estão ligadas.', repair: () => '' },
      ok_app_access: {
        cause: (v) => `O GitHub App alcança ${v.repo} com todas as permissões de que precisa.`,
        repair: () => '',
      },
      ok_app_events: {
        cause: () => 'O App assina todos os eventos que a fábrica lê.',
        repair: () => '',
      },
      ok_branches: {
        cause: (v) =>
          `Branches verificadas no GitHub: ${v.integration} (integração), ${v.preRelease} (pré-release), ${v.release} (release).`,
        repair: () => '',
      },
      ok_label: {
        cause: () => 'Os labels "factory" e "needs-approval" existem.',
        repair: () => '',
      },
      ok_auto_merge_free: {
        cause: (v) =>
          `${v.integration} não exige checks, então a fábrica faz o merge dos próprios pull requests.`,
        repair: () => '',
      },
      ok_auto_merge_allowed: {
        cause: (v) =>
          `${v.integration} exige checks, e ${v.repo} permite auto-merge e commits de merge.`,
        repair: () => '',
      },
      ok_merge_queue_none: {
        cause: (v) =>
          `Nem ${v.integration} nem ${v.preRelease} fazem merge por uma merge queue, então a fábrica faz o merge nelas como configurado.`,
        repair: () => '',
      },
      ok_ci_free: {
        cause: (v) => `${v.integration} não exige nenhum check do repositório.`,
        repair: () => '',
      },
      ok_ci_reported: {
        cause: (v) => `Todo check exigido por ${v.integration} apareceu em um commit recente.`,
        repair: () => '',
      },
      ok_checks_parity: {
        cause: (v) => `Todo check exigido por ${v.integration} tem um check da fábrica.`,
        repair: () => '',
      },
      ok_tag: {
        cause: (v) =>
          `tag: ${v.workflow} roda quando uma tag é criada, e o package.json em ${v.ref} está em ${v.version}, uma versão que a próxima tag pode ter.`,
        repair: () => '',
      },
      ok_changesets: {
        cause: (v) =>
          `changesets: .changeset/config.json está em ${v.ref}, então o workflow de release de ${v.repo} cria as próprias tags.`,
        repair: () => '',
      },
      ok_none: {
        cause: (v) =>
          `none: ${v.repo} não tem .changeset/config.json nem workflow que rode numa tag, então a fábrica cria as tags de release e nada mais é publicado.`,
        repair: () => '',
      },
      ok_recipe: {
        cause: () => 'A receita não tem problema nem domínio esperando aprovação.',
        repair: () => '',
      },
      ok_sandbox: {
        cause: () => 'O provedor de sandbox não recusou a última execução.',
        repair: () => '',
      },
      ok_sandbox_slots: {
        cause: (v) =>
          `O provedor de sandbox não recusou a última execução. ${v.up} de ${v.limit} sandboxes estão ativos, ${v.atWork} com dono trabalhando.`,
        repair: () => '',
      },
    },
    tried: TRIED,
  },
  assist: {
    label: {
      goal: 'Me ajude a dizer',
      job: 'Me ajude a dizer',
      issue: 'Melhorar isto',
      changes: 'Me ajude a dizer',
      resolution: 'Me ajude a dizer',
      pr_title: 'Melhorar isto',
      pr_description: 'Me ajude a dizer',
      scorer: 'Me ajude a dizer',
      setup: 'Configure para mim',
      request_bug: 'Me ajude a dizer',
      request_feature: 'Me ajude a dizer',
      request_other: 'Me ajude a dizer',
      answer: 'Me ajude a responder',
    },
    working: 'Trabalhando nisso…',
    needsWords: 'Escreva algumas palavras primeiro.',
    suggestion: 'Sugestão',
    fallbackChecks:
      'O assistente não conseguiu responder. Estas verificações vêm do package.json do projeto e ainda precisam ser testadas.',
    extraDomains: (domains) => `Domínios extras: ${domains}`,
    use: 'Usar isto',
    dismiss: 'Descartar',
    askChange: 'Pedir uma mudança',
    changePlaceholder: 'Quer diferente? Diga o quê, com as suas palavras',
    change: 'Mudar',
  },
  lineAlert: {
    region: 'Linhas paradas',
    line: (repository: string, surface: string, forHow: string) =>
      `${repository}: linha parada há ${forHow}, ${surface} está vermelha. Nada mais roda nem integra ali até ficar verde.`,
    lineFixFirst: (repository: string, surface: string, forHow: string) =>
      `${repository}: linha parada há ${forHow}, ${surface} está vermelha. A correção vai na frente; o resto continua rodando.`,
    fix: (issue: number, attempt: number) =>
      attempt > 1 ? `Correção #${issue}, tentativa ${attempt}` : `Correção #${issue}`,
    person: (issue: number) => `#${issue} precisa de uma pessoa`,
  },
  baseAlert: {
    region: 'Branches de integração vermelhas',
    line: (repository: string, branch: string, checks: string, held: number, forHow: string) =>
      `${repository}: ${branch} está vermelha há ${forHow} em ${checks}, segurando ${held} ${held === 1 ? 'entrega' : 'entregas'}.`,
  },
  pulse: {
    region: 'Métricas da fábrica',
    show: 'Ver métricas',
    hide: 'Esconder métricas',
    groups: { speed: 'Velocidade', efficiency: 'Eficiência', quality: 'Qualidade' },
    labels: {
      deliveredLastHour: 'Entregas na última hora',
      perHour: 'Por hora, últimas 24h',
      leadTime: 'Lead time mediano, 24h',
      deliveredLast24Hours: 'Entregas em 24h',
      queued: 'Na fila',
      working: 'Em andamento',
      first_pass_checks: 'Checks verdes de primeira',
      cost_per_delivery: 'Custo por entrega',
      rework_rounds: 'Rodadas de retrabalho por tarefa',
      first_review_approval: 'Aprovadas na 1ª revisão',
      change_failure: 'Entregas que voltaram',
      handoff_share: 'Passadas para uma pessoa',
    } as Record<string, string>,
    out: 'fora da faixa normal',
    drift: 'desviando',
    day: (day: string) => `medido em ${day}`,
  },
  leadTimeLimits: {
    atRisk: 'Minutos até uma tarefa ficar em risco',
    overdue: 'Minutos até uma tarefa estourar o prazo',
    atRiskPlaceholder: 'Vazio: o padrão da fábrica (120 minutos, 2 horas)',
    overduePlaceholder: 'Vazio: o padrão da fábrica (480 minutos, 8 horas)',
    help: 'O lead time conta do momento em que a issue entra na fábrica até a entrega do trabalho. Passado o primeiro limite, o card ganha borda âmbar; passado o segundo, borda vermelha.',
    invalid: (min: number, max: number) =>
      `Cada limite é um número inteiro de minutos, de ${min} a ${max}, e o primeiro é menor que o segundo.`,
  },
  runLimit: {
    label: 'Minutos que uma execução pode durar',
    placeholder: 'Vazio: o padrão da fábrica (90 minutos)',
    help: 'Aumente quando as verificações forem lentas e uma execução terminar por tempo antes de a revisão acabar.',
    invalid: (min: number, max: number) =>
      `Uma execução pode durar de ${min} a ${max} minutos inteiros.`,
  },
  onboarding: {
    title: 'Primeiros passos',
    stepsLabel: 'Passos para ligar um repositório',
    reopen: 'Rever este passo',
    stepState: { done: 'concluído', failed: 'falhou', pending: 'não iniciado' },
    steps: {
      connect: 'Conectar o GitHub',
      choose: 'Escolher um repositório',
      enable: 'Ligar',
      verify: 'Testar a conexão',
    },
    connect: {
      about: 'A fábrica precisa disto para chegar ao GitHub.',
      ready: 'O GitHub está conectado.',
      loading: 'Verificando a conexão…',
    },
    choose: {
      about: 'Escolha o repositório em que a fábrica pode trabalhar.',
      search: 'Buscar repositórios',
      none: 'Nenhum repositório corresponde à busca.',
      empty:
        'O App ainda não alcança nenhum repositório. Instale-o no GitHub e escolha os repositórios.',
      private: 'Privado',
      public: 'Público',
      pick: 'Ligar',
      picking: 'Ligando…',
      chosen: (name: string) => `${name} está ligado.`,
      loading: 'Lendo seus repositórios…',
    },
    enable: {
      about: (name: string) =>
        `A fábrica está verificando ${name}. Resolva o que estiver bloqueado.`,
      ready: 'Nada bloqueia este repositório. Já dá para dar o primeiro trabalho a ele.',
      notRead: 'Alguns itens não puderam ser lidos, então não contam como certos.',
      firstJob: 'Abrir o primeiro trabalho',
    },
    verify: {
      about: (name: string) =>
        `Dê o rótulo "factory" a uma issue de ${name}, ou comente em uma. Esta página espera o GitHub avisar a fábrica.`,
      waiting: 'Esperando uma entrega do GitHub…',
      verified: 'Conexão com o GitHub verificada.',
      received: (event: string, when: string) => `"${event}" recebido ${when}.`,
      late: 'Nada chegou ainda. Verifique isto:',
      secret:
        'O segredo do webhook nas configurações do GitHub App precisa ser igual a GITHUB_WEBHOOK_SECRET, senão toda entrega é recusada.',
      events:
        'O App precisa assinar os eventos que a fábrica lê, pelo menos "Issues" e "Issue comment".',
      skip: 'Pular o teste',
      skipped: 'A conexão não foi testada. Ainda dá para dar o primeiro trabalho ao repositório.',
    },
  },
  repositoryDetail: {
    open: 'Abrir a página deste repositório',
    back: 'Voltar aos repositórios',
    loading: 'Carregando…',
    notFound: 'Este repositório não existe ou não está habilitado.',
    runs: 'Execuções',
    noTasks: 'Nenhuma tarefa neste repositório ainda.',
    noPasses: 'Nenhuma passada de agente ainda.',
    passes: 'Últimas passadas dos agentes',
    task: 'Tarefa',
    role: 'Papel',
    agent: 'Agente',
    model: 'Modelo',
    time: 'Tempo',
    cost: 'Custo',
    unknownCost: 'desconhecido',
    result: 'Resultado',
    ok: 'ok',
    failed: 'falhou',
    seconds: (n: string) => `${n} s`,
    findings: 'Achados',
    noFindings: 'Nenhum achado aberto.',
    patterns: 'Padrões de revisão',
    noPatterns: 'Nenhum padrão de revisão.',
    indicators: 'Indicadores',
    noIndicators: 'Nenhum indicador tem pontos para este repositório ainda.',
    gap: 'sem ponto',
    samples: (n: number) => `${n} amostras`,
    costByRole: 'Custo por papel, últimos 14 dias',
    noCost: 'Nenhuma passada de agente nos últimos 14 dias.',
    passCount: 'Passadas',
    unknownShare: 'Custo desconhecido',
    reviewRounds: 'Rodadas de revisão, últimos 14 dias',
    noReviews: 'Nenhuma tarefa revisada nos últimos 14 dias.',
    reviewer: 'Revisor',
    reviewedTasks: 'Tarefas revisadas',
    plateau: 'Chegou a um impasse',
    changesPerTask: 'Mudanças por tarefa',
    overlay: 'Sobreposição',
    noOverlay:
      'Nenhuma sobreposição: as execuções usam as configurações do repositório como estão.',
    overlayInstruction: (role: string) => `Instrução para o ${role}`,
    overlaySkill: (skill: string, roles: string) => `Habilidade ${skill} ligada para ${roles}`,
    overlayRunLimit: (minutes: number) => `Limite de execução ${minutes} min`,
    overlayCostLimit: (cost: string) => `Limite de custo ${cost}`,
    adjustments: 'Ajustes',
    noAdjustments: 'Nenhum ajuste da sobreposição ainda.',
    adjustmentStates: {
      proposed: 'proposto',
      applied: 'aplicado',
      kept: 'mantido',
      undone: 'desfeito',
      refused: 'recusado',
    },
    changeOf: {
      add_instruction: (role: string, text: string) => `Acrescentar para o ${role}: ${text}`,
      turn_on_skill: (skill: string, roles: string) => `Ligar ${skill} para ${roles}`,
      set_limits: (limits: string) => `Definir os limites: ${limits}`,
      other: (kind: string, what: string) => `${kind}: ${what}`,
    },
    proposedBy: (who: string, mode: string) => `por ${who}, ${mode}`,
    measure: 'Medida',
    notMeasured: 'Ainda não medido.',
    measureLine: (indicator: string, before: string, after: string) =>
      `${indicator}: ${before} antes, ${after} depois`,
    worse: 'pior',
    noValue: 'nenhum',
    indicatorNames: {
      released_without_person: 'Liberadas sem uma pessoa',
      sent_back: 'Devolvidas',
      checks_red: 'Verificações vermelhas',
      cost_per_task: 'Custo por tarefa',
    },
    undo: 'Desfazer',
    undoing: 'Desfazendo…',
  },
  repositories: {
    settingsOf: 'Configurações de',
    title: 'Repositórios',
    refresh: 'Atualizar',
    installOnGitHub: 'Instalar no GitHub',
    loading: 'Carregando…',
    waiting:
      'Esperando o GitHub. Escolha a conta e os repositórios lá e volte: esta página percebe sozinha.',
    confirmed: 'O GitHub confirmou a instalação.',
    installedOn: (accounts: string, count: number) =>
      `Instalado em ${accounts}. ${count} repositórios estão ao alcance.`,
    inReach: (count: number) => `${count} repositórios estão ao alcance.`,
    enableBelow: 'Ative abaixo os repositórios que você quer.',
    githubFailed: 'Não deu para consultar o GitHub',
    notConnectedTitle: 'O GitHub App não está conectado',
    notConnectedDescription:
      'A fábrica ainda não tem um GitHub App, então não consegue listar repositórios. Conecte-o na página de Configuração.',
    openSetup: 'Abrir Configuração',
    installationsLabel: 'Instalações',
    installation: {
      installedOn: 'Instalado em',
      every: 'todos os repositórios',
      chosen: 'os repositórios escolhidos lá',
      manage: 'Gerenciar no GitHub',
      signedInAs: (account: string) =>
        `(O GitHub só mostra essa página quando você está logado como ${account}.)`,
    },
    noneTitle: 'O App ainda não alcança nenhum repositório',
    noneDescription:
      'Instale o App no GitHub e escolha os repositórios em que ele pode trabalhar. Depois, atualize.',
    private: 'Privado',
    public: 'Público',
    noAccess: 'O App não tem acesso',
    enabled: 'Ativo',
    enable: 'Ativar',
    disable: 'Desativar',
    settings: {
      saved: 'Salvo.',
      checks: 'Verificações, uma por linha no formato nome: comando',
      sandboxImage: 'Imagem do sandbox',
      imageDefault: 'Padrão',
      imageBrowser: 'Com navegador headless',
      imageGo: 'Com Go, task e golangci-lint',
      sandboxImageHelp:
        'A imagem com navegador traz o Chromium em /usr/bin/chromium. A imagem Go traz Go, task e golangci-lint, e baixa os módulos pelo proxy.golang.org. Acrescente ` @artifacts dir/` ao fim da linha de uma verificação para guardar os arquivos que ela gera ali.',
      checksPlaceholder: 'Vazio roda npm test. Por exemplo: unit: pnpm test',
      integrationChecks: 'Checks de integração, um por linha no formato nome: comando',
      integrationChecksPlaceholder: 'Vazio não roda nenhum. Por exemplo: e2e: pnpm test:e2e',
      integrationChecksHelp:
        'Rodam no merge do trabalho com a branch de integração, depois das verificações acima.',
      integrationChecksAssistContext:
        'Só os checks de integração: um por linha no formato nome: comando, rodados no merge do trabalho com a branch de integração depois que as verificações acima instalaram o projeto (por exemplo testes de ponta a ponta ou de banco de dados). Não as verificações acima, nem correções.',
      fixes: 'Correções, um comando por linha, rodadas antes das verificações',
      fixesAssistContext:
        'Só os comandos de correção: um comando de shell por linha que reescreve arquivos e não decide nada (um formatador, um autofix de lint), sem nome na frente. Não são verificações.',
      fixesPlaceholder: 'Vazio não roda nenhuma. Por exemplo: pnpm prettier --write .',
      riskPatterns: 'Caminhos de risco, um por linha, como high: ou medium: e um glob',
      riskPatternsAssistContext:
        'Só padrões de caminho: um por linha como high: <glob> ou medium: <glob>, para os arquivos cuja mudança é mais arriscada que a maioria (migrações, autenticação, pagamento, API pública, infraestrutura). Sem comandos. Um arquivo Markdown nunca é avaliado pelo caminho, então um padrão para ele não tem efeito.',
      riskPatternsHelp:
        'Um arquivo Markdown nunca é avaliado pelo caminho, então um padrão para ele não tem efeito.',
      riskPatternsPlaceholder: 'Vazio usa os padrões. Por exemplo: high: src/server/auth/**',
      domains: 'Domínios extras que o sandbox pode acessar',
      domainsPlaceholder:
        'GitHub, o agente e o registro do npm ficam sempre abertos. Para Python: pypi.org, files.pythonhosted.org',
      baseBranch: 'Branch de onde o trabalho parte',
      defaultPlaceholder: 'workspace (o padrão)',
      baseBranchHelp: (defaultBranch: string) =>
        `A fábrica junta aqui o trabalho pronto. Deixe vazio para usar workspace. A branch develop passa a levar a pré-versão, e ${defaultBranch} a versão final. As branches que faltam são criadas para você.`,
      theDefaultBranch: 'a branch padrão',
      releaseBranch: 'Branch onde a versão final chega',
      releaseBranchDefault: (defaultBranch: string) => `${defaultBranch} (o padrão)`,
      releaseBranchHelp:
        'Só é preciso quando a branch padrão é develop, onde fica a pré-versão: informe main, ou a branch que suas versões finais usam.',
      linearTeam: 'Time do Linear que alimenta este repositório',
      linearTeamHelp:
        'O id de um time do Linear. Os itens desse time que levam o rótulo abaixo viram tarefas aqui, depois que o repositório for habilitado. Um time alimenta um repositório. Deixe vazio para não receber nada do Linear.',
      linearLabel: 'Rótulo que pede trabalho no Linear',
      linearLabelDefault: 'factory (o padrão)',
      ask: 'Deixar o agente me fazer perguntas na issue quando algo não estiver claro',
      reviewPulls:
        'Revisar pull requests que a fábrica não abriu, quando o autor pode escrever no repositório (um comentário, nunca uma aprovação)',
      commitAuthor: 'Autor dos commits',
      commitAuthorName: 'Nome do autor dos commits',
      commitAuthorEmail: 'E-mail do autor dos commits',
      commitAuthorNamePlaceholder: 'O App (o padrão)',
      commitAuthorEmailPlaceholder: 'dono@example.com',
      commitAuthorHelp:
        'O autor de cada commit que a fábrica faz neste repositório: os do construtor, os do agente de merge e os merges dela, sem Co-authored-by nem outro trailer. O GitHub App continua sendo o committer, então o GitHub mostra o commit como de autoria desta pessoa e commitado pelo App. A fábrica não assina os commits, então o GitHub não mostra o selo Verified neles, como nos outros commits dela. Os merges que o próprio GitHub faz em um pull request mantêm o App como autor. Deixe os dois vazios para manter o App como autor.',
      builder: 'Construtor',
      reviewer: 'Revisor',
      release: 'Versão final',
      factoryDefault: 'Padrão da fábrica',
      sameAsBuilder: 'O mesmo do construtor',
      manual: 'Só eu, pelo painel',
      trial: 'Registrar o que um agente faria',
      auto: 'Um agente pode publicar',
      delivery: 'Entrega',
      integrate: 'A fábrica faz o merge, a pré-versão e a versão',
      pullRequest: 'Abrir o pull request e parar: outra pessoa faz o merge',
      deliveryAssistContext:
        'Como a fábrica entrega o trabalho aprovado neste repositório. Responda com exatamente uma palavra: `integrate` quando a fábrica faz o merge do próprio pull request, promove para develop com uma tag de pré-versão e publica, ou `pull_request` quando ela só abre o pull request contra a branch de integração, marca como pronto e espera, porque uma pessoa ou uma fila de merge de outra pessoa faz o merge. Com `pull_request` a fábrica nunca faz merge, promoção ou tag; uma verificação obrigatória que falha ainda devolve o trabalho, e a tarefa é integrada e a issue fechada quando alguém fizer o merge.',
      save: 'Salvar configurações',
    },
  },
  setup: {
    providerAccount: {
      change: 'Trocar conta',
      key: 'Nova chave de API',
      save: 'Salvar chave',
      cancel: 'Cancelar',
      checking: 'Verificando a chave…',
      environment: 'Do ambiente',
      saved: 'Conta alterada.',
      failed: 'Não foi possível salvar a chave. Tente novamente.',
      unavailable: 'O provedor não confirmou a chave. Tente novamente.',
      projectMissing: 'Configure a equipe e o projeto da Vercel antes de trocar o token.',
      refused: 'O provedor recusou a chave',
      queued: 'Aguardando a preparação dos modelos da E2B…',
      default: 'Preparando o modelo padrão da E2B…',
      browser: 'Preparando o modelo com navegador da E2B…',
      buildFailed: 'A preparação dos modelos da E2B falhou. A conta anterior continua ativa.',
    },
    labels: {
      events: 'Eventos do webhook',
      secret: 'Segredo do webhook',
      assistant: 'Assistente de escrita',
      chat: 'Conversa e guias',
      repositories: 'Repositórios',
      knowledge: 'Base de conhecimento',
    },
    actions: {
      choose: 'Escolher quais repositórios o aplicativo pode acessar',
      install: 'Instalar e escolher repositórios',
      settings: 'Abrir as configurações do aplicativo',
      keys: 'Gerenciar as chaves',
      credit: 'Adicionar crédito',
      enable: 'Ativar um repositório',
    },
    cliMissing: (mode) =>
      ' A CLI do Claude Code necessária para trocar de conta está ausente ou não pode ser executada. Execute pnpm claude:install no servidor com o usuário do serviço.' +
      (mode === 'configured' ? ' Corrija ou remova FACTORY_CLAUDE_BIN.' : ''),
    say: {
      diagnostic: (v) => setupError(v.error ?? ''),
      knowledgeNone: () =>
        'Opcional. Nenhum repositório de conhecimento foi escolhido. Os agentes usam apenas o código e a issue.',
      syncFailed: (v) =>
        `${v.repository}: a última sincronização falhou: ${setupError(v.error ?? '')}`,
      syncWaiting: (v) => `${v.repository}: aguardando a primeira sincronização.`,
      okf: (v) =>
        `${v.repository}: os agentes conseguem ler o conteúdo, mas ele não segue totalmente o formato OKF: ${okfProblem(v.first ?? '')}${v.more ? ` (e mais ${v.more})` : ''}.`,
      synced: (v) =>
        `${v.repository} em ${v.sha} (${v.branch}), sincronizado em ${v.syncedAt}. ${v.written === 1 ? '1 nota escrita' : `${v.written} notas escritas`}, ${v.pending} em espera.`,
      providerUnknown: (v) =>
        `Esta página não reconhece o provedor indicado em FACTORY_ASSIST_MODEL (“${v.provider}”) e não pode confirmar se a chave está configurada.`,
      assistantOn: () => 'O assistente abaixo de cada campo de texto está ativo.',
      assistantMissing: (v) =>
        `O assistente abaixo de cada campo de texto precisa de ${v.variable} no servidor. Sem essa chave, o restante funciona, mas você precisa escrever os pedidos por conta própria.`,
      dockerDown: (v) =>
        `FACTORY_SANDBOX está definido como docker, mas o serviço do Docker não responde${v.reason ? ` (${dockerReason(v.reason)})` : ''}. Nenhum agente funciona sem um sandbox. Inicie o Docker e permita o acesso do usuário do serviço da fábrica.`,
      e2b: (v) =>
        `Sandboxes da E2B com duração máxima de ${v.minutes} ${v.minutes === 1 ? 'minuto' : 'minutos'} cada.`,
      e2bMissing: () =>
        'FACTORY_SANDBOX está definido como e2b, mas E2B_API_KEY não está configurada. Nenhum agente funciona sem um sandbox.',
      vercel: () => 'As credenciais do Vercel Sandbox estão configuradas.',
      vercelMissing: () =>
        'Falta configurar uma ou mais variáveis entre VERCEL_TOKEN, VERCEL_TEAM_ID e VERCEL_PROJECT_ID. Nenhum agente funciona sem um sandbox.',
      events: () => 'O aplicativo recebe todos os eventos que a fábrica lê.',
      eventsMissing: (v) =>
        `O aplicativo não está inscrito nos eventos ${v.events}, por isso o GitHub não avisa a fábrica quando eles ocorrem. Ative-os nas configurações de eventos do aplicativo.`,
      chatMissing: () =>
        'OPENROUTER_API_KEY não está configurada. Para usar sua assinatura do ChatGPT na conversa e nos guias, escolha o ChatGPT no seletor de modelos.',
      noCredit: () =>
        'A chave do OpenRouter está sem crédito, por isso a conversa e os guias não conseguem responder. Adicione crédito ou escolha o ChatGPT no seletor de modelos.',
      githubMissing: () =>
        'GITHUB_APP_ID e GITHUB_APP_PRIVATE_KEY_PATH não estão configurados. Registre um GitHub App para esta conta e configure ambos em .env.local.',
      reach: (v) =>
        `O aplicativo tem acesso a ${v.count} ${v.count === 1 ? 'repositório' : 'repositórios'}.`,
      install: (v) =>
        `O aplicativo ainda não está instalado em nenhum repositório. Como é privado, apenas ${v.owner ?? 'o proprietário'} pode instalá-lo. Primeiro, entre no GitHub com essa conta.`,
      noDelivery: () => 'O GitHub ainda não fez nenhuma entrega.',
      accepted: () => 'A última entrega foi aceita.',
      deliveryFailed: (v) => `A última entrega recebeu o código ${v.status}. O túnel está ativo?`,
      secret: () => 'Configurado.',
      secretMissing: () =>
        'GITHUB_WEBHOOK_SECRET não está configurado, por isso todas as entregas são recusadas.',
      enabled: (v) =>
        v.count === 1 ? '1 repositório ativado.' : `${v.count} repositórios ativados.`,
      noneEnabled: () =>
        'Nenhum repositório está ativado, por isso adicionar uma etiqueta a uma issue não inicia o trabalho.',
      subscription: () => 'Pago pela sua assinatura.',
      apiKey: () => 'Pago com uma chave de API.',
      refused: (v) =>
        `O OpenRouter recusou ${v.variable} (HTTP ${v.status}${v.said ? `: ${v.said}` : ''}). Todos os assistentes que usam essa chave falham até que ela seja substituída.`,
      docker: (v) =>
        v.count === undefined
          ? 'Sandboxes do Docker nesta máquina.'
          : `Sandboxes do Docker nesta máquina (${v.count} em execução agora).`,
      credit: (v) =>
        v.balance === undefined
          ? 'A chave do OpenRouter está configurada.'
          : `A chave do OpenRouter tem US$ ${v.balance.replace('.', ',')} de saldo.`,
    },
    title: 'Configuração',
    checkAgain: 'Conferir de novo',
    loading: 'Carregando…',
    status: { ok: 'Pronto', warn: 'Conferir', missing: 'Necessário' },
    readyTitle: 'Pronto para construir',
    readyDescription: 'Abra Pedidos para descrever o trabalho e acompanhar até entrar no ar.',
    planTheWork: 'Planejar o trabalho',
    notReadyTitle: 'Ainda não está pronto',
    notReadyDescription: 'Resolva as linhas marcadas como Necessário e confira de novo.',
    sampleTitle: 'Veja uma tarefa do começo ao fim',
    sampleDescription:
      'Antes de conectar qualquer coisa, assista a uma execução gravada de uma tarefa real, da issue à release.',
    watchSample: 'Assistir à execução de exemplo',
    openPeople: 'Pessoas',
    openMachineKeys: 'Chaves de máquina',
    machineKeys: {
      title: 'Chaves de máquina',
      about:
        'Chaves para os programas que chamam este painel: a verificação de release, o portão do autodeploy e a sua própria automação. Cada chave tem um escopo e expira em no máximo 90 dias. Um programa a envia como cabeçalho bearer. O painel mostra uma chave uma única vez, quando você a cria, e guarda só uma impressão dela.',
      name: 'Nome',
      placeholder: 'verificação de release do staging',
      scope: 'Escopo',
      scopes: {
        release_check: 'Verificação de release',
        self_deploy_gate: 'Portão do autodeploy',
        operator: 'Operador',
      },
      scopeAbout: {
        release_check: 'O que uma rodada da verificação de release precisa deste painel.',
        self_deploy_gate: 'Só o quadro e uma tarefa, que o portão do autodeploy lê.',
        operator: 'Toda a API do painel, para a sua própria automação.',
      },
      expires: 'Expira em',
      days: (n: number) => (n === 1 ? '1 dia' : `${n} dias`),
      create: 'Criar chave',
      created: (name: string) =>
        `A chave ${name}. Copie agora: o painel não vai mostrá-la de novo.`,
      copied: 'Já copiei',
      revoke: 'Revogar',
      none: 'Nenhuma chave ainda.',
      loading: 'Carregando…',
      expiresAt: (when: string) => `expira ${when}`,
      lastUsed: (when: string) => `usada pela última vez ${when}`,
      neverUsed: 'nunca usada',
      states: { active: 'Ativa', expired: 'Expirada', revoked: 'Revogada' },
      context:
        'Um nome para uma chave de máquina: quem vai usá-la e onde, como a verificação de release do painel de staging.',
    },
    people: {
      title: 'Pessoas',
      about:
        'Pessoas que você deixa entrar no painel além de você. Quem solicita cria pedidos e acompanha os seus; o gerente de produto vê todos os pedidos, define a prioridade e aceita o trabalho; quem observa acompanha todos os pedidos e não muda nada. Você continua o único dono.',
      provider: 'Conta',
      github: 'GitHub',
      google: 'Google',
      accountGithub: 'Login do GitHub',
      accountGoogle: 'E-mail do Google',
      placeholderGithub: 'octocat',
      placeholderGoogle: 'nome@exemplo.com',
      role: 'Papel',
      roles: { requester: 'Solicitante', pm: 'Gerente de produto', viewer: 'Observador' },
      add: 'Adicionar',
      remove: 'Remover',
      none: 'Ninguém ainda. Só você pode entrar.',
      loading: 'Carregando…',
      githubId: (id: string) => `id do GitHub ${id}`,
      context:
        'Uma pessoa para deixar entrar no painel: um login do GitHub (o painel guarda o id numérico) ou um e-mail do Google.',
    },
    push: {
      retry: 'Consultar notificações novamente',
      allRequests: 'Receber notificações de todos os pedidos',
      label: 'Notificações neste dispositivo',
      off: 'Desligadas',
      on: 'Ligadas',
      notConfigured: 'Não configurado',
      unsupported: 'Este navegador não recebe notificações. Instale o painel e abra-o por HTTPS.',
      notConfiguredHelp:
        'Defina antes as chaves de push e a origem do painel no servidor (veja o README).',
      denied: 'As notificações estão bloqueadas para este site no navegador.',
      turnOn: 'Ligar',
      turnOff: 'Desligar',
      sendTest: 'Enviar um teste',
      devices: 'Dispositivos',
      noDevices: 'Nenhum dispositivo ainda.',
      remove: 'Remover',
      testResult: (sent: number) =>
        sent === 1 ? 'Enviado para 1 dispositivo.' : `Enviado para ${sent} dispositivos.`,
    },
  },
  sample: {
    badge: 'Exemplo',
    title: (title: string) => `Exemplo: ${title}`,
    notice: 'Uma execução gravada, não um trabalho desta instalação',
    noticeDescription: (repository: string) =>
      `Isto repete uma execução que a fábrica fez em ${repository}. Nada aqui roda: nenhum agente, nenhum sandbox e nenhuma chamada ao GitHub, e nada é salvo.`,
    back: 'Voltar à Configuração',
    play: 'Reproduzir',
    pause: 'Pausar',
    next: 'Próximo estágio',
    restart: 'Recomeçar',
    progress: (step: number, total: number) => `Estágio ${step} de ${total}`,
    at: (hour: string) => `${hour} UTC`,
    undated: 'sem data no registro público',
    from: (source: string) => `Fonte: ${source}`,
    source: 'De onde vem esta execução',
  },
  login: {
    title: 'Entrar',
    notConfigured:
      'Ninguém consegue entrar ainda: o painel não oferece nenhuma conta. Defina FACTORY_PANEL_SECRET (com pelo menos 32 caracteres), FACTORY_PANEL_URL, as contas do dono (FACTORY_OWNER_GITHUB_IDS ou FACTORY_OWNER_GOOGLE_EMAILS) e as credenciais de entrada do GitHub ou do Google no .env, e reinicie o servidor.',
    statusFailed: 'Não foi possível perguntar ao servidor se a entrada está configurada.',
    withGithub: 'Entrar com o GitHub',
    withGoogle: 'Entrar com o Google',
    refused: 'Esta conta não pode entrar nesta fábrica.',
    emailNotVerified: 'O Google não verificou o e-mail desta conta, então ela não pode entrar.',
    providerFailed: 'A entrada não terminou. Tente de novo.',
  },
  errorPage: {
    title: 'Não foi possível desenhar esta página',
    message:
      'Seus dados estão a salvo: só esta tela falhou. Recarregue, e se falhar de novo, a Saúde mostra o que a fábrica relata.',
    reload: 'Recarregar a página',
    health: 'Abrir a Saúde',
    home: 'Ir para a caixa de entrada',
  },
  health: {
    title: 'Saúde',
    loading: 'Carregando…',
    findings: 'Problemas encontrados',
    nothingWrong: 'Não há nada de errado com a fábrica agora.',
    setupMissing: {
      title: 'A configuração não está pronta',
      detail: 'A fábrica não pode receber trabalho até que a configuração necessária esteja feita.',
      open: 'Abrir Configuração',
    },
    setupUnknown: 'A Configuração ainda não disse se a fábrica está pronta para receber trabalho.',
    since: (when: string) => `desde ${when}`,
    task: (id: number) => `Tarefa ${id}`,
    snapshot: (id: string) => `Instantâneo ${id}`,
    confirmSnapshot: (id: string) => `Apagar o instantâneo ${id}? Não dá para recuperá-lo.`,
    findingKind: { stalled: 'parado', orphaned: 'órfão' },
    findingDetail,
    kind: {
      run: 'Uma execução parou de andar',
      queued_run: 'Uma tarefa está na fila e nada vai executá-la',
      queue: 'As execuções na fila de um repositório não estão começando',
      answer_resume: 'Uma resposta nunca foi retomada',
      snapshot: 'Um instantâneo de que ninguém precisa',
      revert: 'Uma reversão nunca foi confirmada',
      back_merge: 'Um back-merge tem conflito e nada vai fazer o merge dele',
      handoff_merge: 'Um trabalho reservado para uma pessoa foi mergeado, e não por uma pessoa',
      review_send_back: 'Uma revisão pediu mudanças, e o GitHub impediu que a tarefa voltasse',
    },
    openOnGithub: 'Abrir no GitHub',
    assistProvider: {
      title: 'O provedor de modelo dos assistentes está recusando as chamadas',
      detail: (provider: string) =>
        `${provider} recusa os assistentes do painel porque a conta da chave está sem crédito. Adicione crédito a essa conta ou aponte FACTORY_ASSIST_MODEL para outro provedor.`,
      assistants: (names: string) => `Recusados: ${names}.`,
      authDetail: (provider: string) =>
        `${provider} recusa a própria chave (HTTP 401), então todo assistente nele falha: o chat, os guias, o coordenador, o juiz de prontidão e os avaliadores. Troque a chave no servidor; a Configuração mostra o que ${provider} disse.`,
    },
    actions: {
      run: {
        label: 'Recomeçar',
        confirm:
          'Recomeçar esta tarefa? A branch dela é apagada. Se a execução ainda estiver viva, duas vão disputar o mesmo trabalho.',
      },
      queued_run: { label: 'Recomeçar' },
      answer_resume: { label: 'Retomar de novo' },
      snapshot: {
        label: 'Apagar o instantâneo',
        confirm: 'Apagar este instantâneo? Não dá para recuperá-lo.',
      },
      revert: { label: 'Mostrar como vermelho' },
      handoff_merge: {
        label: 'Aceitar o merge',
        confirm:
          'Aceitar este merge? Leia antes o pull request no GitHub: a tarefa é integrada a partir do merge, e o pré-lançamento é feito com ele.',
      },
    },
    cost: {
      title: 'Custo',
      last24: 'Últimas 24 horas',
      last7: 'Últimos 7 dias',
      allTime: 'Desde o início',
      perTask: (tasks: number) => `Por tarefa (${tasks})`,
      agent: 'Agente',
      role: 'Papel',
      runs: 'Execuções',
      cost: 'Custo',
      averageTime: 'Tempo médio',
      failed: 'Falharam',
      quota: 'Sem cota',
      notReported: 'não informado',
      partlyReported: (reported: number, runs: number) => `(${reported} de ${runs} informados)`,
      none: 'Nenhum agente rodou ainda.',
    },
    selfDeploy: {
      title: 'Deploys em produção',
      none: 'Nenhuma release foi avaliada ainda.',
      serving: (commit: string) => `Produção em execução ${commit}`,
      outcome: {
        gate_passed: 'validação em staging aprovada',
        gate_failed: 'validação em staging falhou',
        read_failed: 'falha de leitura',
        blocked: 'não implantada',
        waiting: 'esperando tarefas em andamento',
        trial: 'teste, não implantada',
        deploying: 'implantando',
        deployed: 'implantada',
        rolled_back: 'revertida',
        failed: 'falhou',
      },
      commits: (before: string, target: string) => `de ${before} para ${target}`,
      after: (commit: string) => `agora serve ${commit}`,
      unknown: 'desconhecido',
    },
  },
  watch: {
    title: 'Branch padrão depois da versão final',
    label: 'Branch padrão',
    status: {
      watching: 'acompanhando as verificações da branch padrão',
      reverting: 'a branch padrão ficou vermelha, abrindo uma reversão',
      green: 'a branch padrão continuou verde',
      red: 'a branch padrão ficou vermelha',
      silent: 'sem veredito: as verificações nunca responderam',
    },
    release: 'versão final',
    merge: 'merge',
    revert: 'Pull request de reversão',
    noRevert: 'Não foi possível abrir um pull request de reversão.',
    dealtWith: 'resolvido',
    handled: 'Já resolvi',
  },
  recipe: {
    reading: 'Lendo .factory/setup.json…',
    unusable: 'Não dá para usar a receita',
    label: 'Receita',
    none: 'Não há .factory/setup.json na branch padrão, então uma execução usa só as configurações acima.',
    from: 'De .factory/setup.json na branch padrão',
    install: 'Instalação:',
    checks: 'Verificações, quando nenhuma foi definida acima:',
    waits: 'espera por você',
    open: 'aberto',
    alsoReach: (domains: string) => `A próxima execução também acessaria ${domains}.`,
    approve: (count: number) =>
      `Aprovar ${count === 1 ? 'este domínio' : `estes ${count} domínios`}`,
  },
  reviewPatterns: {
    label: 'Padrões da revisão',
    about:
      'Uma classe de defeito que o revisor bloqueou em três ou mais tarefas deste repositório em 30 dias. A fábrica grava uma nota para o próximo construtor; você também pode propô-la como regra, o que abre um pull request no repositório de conhecimento para você mesclar.',
    none: 'Nenhum padrão ainda.',
    tasks: (count: number) => `${count} tarefas`,
    noted: 'Nota gravada',
    notNoted: 'Sem nota (trial)',
    before: 'Tarefas que ela bloqueou nos 30 dias antes da nota',
    after: 'e nos 30 dias depois',
    measuring: 'Medido 30 dias depois da nota.',
    propose: 'Propor como regra',
    opened: 'Pull request aberto:',
  },
  knowledge: {
    okfProblem,
    label: 'Base de conhecimento',
    about: (branch: string) =>
      `Um repositório seu que todos os agentes consultam, no sandbox e no painel. As regras ficam em knowledge/ e só mudam por pull request seu. A fábrica busca o repositório a cada minuto e grava as próprias notas na branch ${branch}, nunca na sua.`,
    repository: 'Repositório',
    repositoryLabel: 'Repositório da base de conhecimento',
    none: 'Nenhum',
    rulesBranch: 'Branch das regras',
    defaultBranch: 'a padrão',
    save: 'Salvar',
    checking: 'Conferindo…',
    rules: 'Regras',
    notes: 'Notas',
    defaultBranchName: 'branch padrão',
    notesCount: (written: number, pending: number) => `${written} gravadas, ${pending} esperando`,
    lastFetch: 'Última busca',
    never: 'ainda não',
    failed: 'Falhou',
    failure: (error: string, when: string) =>
      `${setupError(error)} (${when}). Os agentes seguem lendo o último commit bom.`,
    notOkf:
      'Os agentes já leem este repositório, mas ele não segue o Open Knowledge Format em tudo. A fábrica pode abrir um pull request que acrescenta o que falta, sem mudar nenhum texto que já existe.',
    propose: 'Propor a estrutura',
    opened: 'Pull request aberto:',
    afterMerge: 'Depois do merge, a fábrica lê a estrutura nova em até um minuto.',
    gapsTitle: 'Regras que os agentes não encontraram',
    gapsAbout:
      'Perguntas sobre este projeto que a base de conhecimento não respondeu. Escreva a regra e marque a pergunta como respondida; uma pergunta feita por três tarefas também vira uma issue no repositório de conhecimento.',
    askedBy: (count: number) =>
      count === 1 ? 'Perguntada por 1 tarefa:' : `Perguntada por ${count} tarefas:`,
    markAnswered: 'Marcar como respondida',
    dismiss: 'Descartar',
    candidatesTitle: 'Respostas que podem ser regras',
    candidatesAbout:
      'Perguntas que uma tarefa fez a você e que você já respondeu. Uma resposta que vale para o projeto inteiro pertence à base de conhecimento.',
  },
  account: {
    tryAgain: 'Tentar de novo',
    cancel: 'Cancelar',
    checking: (limit: string) =>
      `Conferindo a conta com uma chamada de teste. Pode levar até ${limit}.`,
    oneMinute: 'um minuto',
    twoMinutes: 'dois minutos',
    signInOther: 'Entrar com outra conta',
    claude: {
      label: 'Trocar a conta do Claude Code',
      idle: 'A conta do Claude Code estourou o limite, ou você quer usar outra? Entre com a outra conta aqui.',
      step1:
        'Abra a página de login e entre na conta que quer usar. Se o navegador já estiver numa conta, saia dela antes ou use uma janela anônima.',
      openLogin: 'Abrir a página de login',
      step2: 'A página vai mostrar um código. Copie e cole aqui:',
      codeLabel: 'Código da página de login',
      codePlaceholder: 'Cole o código inteiro, com o #',
      connect: 'Conectar',
      done: 'Pronto: a fábrica já usa a conta nova, sem reiniciar nada. Testei com uma chamada e ela respondeu.',
      ownerOnly:
        'Só o dono, entrando com a conta dele, pode trocar a conta do Claude Code. Entre para trocá-la.',
    },
    codex: {
      label: 'Trocar a conta do Codex',
      connected: (email: string | undefined, plan: string | undefined) =>
        `Conectado${email ? ` como ${email}` : ''}${plan ? ` (plano ${plan})` : ''}. A conta estourou o limite, ou você quer usar outra? Entre com a outra conta aqui.`,
      unusable: (problem: string) =>
        `O login do Codex que está aqui não pode ser usado: ${problem}`,
      noAccount: 'O Codex ainda não tem uma conta do ChatGPT. Entre com ela aqui.',
      connect: 'Conectar o Codex',
      ownerOnly:
        'Só o dono, entrando com a conta dele, pode trocar a conta do Codex. Entre para trocá-la.',
      open: 'Abra',
      thenType: 'na conta do ChatGPT que quer usar e digite o código',
      waitHint:
        'Se o navegador já estiver em outra conta, saia dela antes ou use uma janela anônima. Esta página percebe sozinha quando você terminar.',
      done: (email: string | undefined) =>
        `Pronto: a fábrica já usa a conta nova${email ? ` (${email})` : ''}, sem reiniciar nada. Testei com uma chamada e ela respondeu.`,
    },
  },
  composer: {
    moreActions: 'Mais ações',
    message: 'Mensagem',
    stop: 'Parar',
    send: 'Enviar',
    placeholder: 'Pergunte',
    startIssue: { label: 'Abrir uma issue', text: 'Quero abrir uma issue para ' },
    startPlan: { label: 'Planejar um objetivo', text: 'Quero planejar este objetivo: ' },
    startStuck: { label: 'Ver o que travou', text: 'Quais tarefas travaram e por quê?' },
  },
  chatgpt: {
    label: 'Conectar o ChatGPT',
    intro: 'Conecte a sua assinatura do ChatGPT para conversar com este modelo.',
    open: 'Abra',
    typeCode: 'e digite o código',
    waitHint: 'Esta página percebe sozinha quando você terminar.',
    connect: 'Conectar o ChatGPT',
    failed: 'Não deu certo:',
  },
  chat: {
    notFound: 'Não encontrei essa conversa.',
    notSaved: 'Esta conversa não foi salva. Tento de novo depois da próxima resposta.',
    loading: 'Carregando…',
    ready: 'Pronto quando você quiser.',
    askFactory: 'Pergunte à fábrica',
    metaDescription: 'Converse com a fábrica.',
    failedTitle: 'Não consegui responder',
    noAnswer:
      'O assistente não respondeu. Não posso confirmar se a ação foi realizada. Confira antes de tentar de novo.',
    issueDetail: {
      description: 'Descrição',
      labels: 'Etiquetas',
      comments: 'Comentários',
      empty: 'Nenhum',
      failed: 'Não foi possível ler esta issue do GitHub.',
    },
    useLastMessage: 'Usar a última mensagem como issue',
    createManually: 'Criar issue manualmente',
    checkIssue: 'Confira o GitHub primeiro para evitar uma issue duplicada.',
    issueCreated: 'Issue criada',
    failedHint:
      'O modelo não respondeu. O mais comum é a chave do OpenRouter estar sem crédito ou sem permissão para este modelo. A página "Configuração" mostra o que está pronto. Tente de novo em instantes.',
    blurbs: {
      openrouter: 'Uma chave da OpenRouter, pago por uso',
      codex: 'A sua assinatura do ChatGPT (Codex)',
    },
    suggestions: ['Como está a fábrica agora?', 'O que precisa de mim?', 'Como anda o backlog?'],
    approve: 'Aprovar',
    reject: 'Recusar',
    looked: 'Consultou',
    did: 'Fez',
    refused: 'Você recusou',
    model: 'Modelo',
  },
  engine: {
    roleLabel: {
      builder: 'Agente de código do Construtor',
      planner: 'Agente de código do Planejador',
      reviewer: 'Agente de código do Revisor',
      merger: 'Agente de código do Mesclador',
      security: 'Agente de código do Revisor de segurança',
      lens: 'Agente de código da Lente',
    },
    roleName: {
      builder: 'Construtor',
      planner: 'Planejador',
      reviewer: 'Revisor',
      merger: 'Mesclador',
      security: 'Revisor de segurança',
      lens: 'Lente',
    },
    pinnedEffort: (level: string) =>
      `Sempre ${level}, o mais alto que este modelo oferece; não dá para baixar`,
    pinnedUnknown:
      'O esforço mais alto deste modelo não é conhecido, então a revisão de segurança não roda',
    choice: (label: string) => `Escolha: ${label}`,
    sameAsBuilder: (builder: string) => `O mesmo do Construtor (${builder})`,
    sameAsReviewer: (reviewer: string) =>
      `O mesmo do Revisor (${reviewer}), com o modelo e o esforço dele`,
    unavailable: ' (indisponível)',
    model: 'Modelo',
    modelOf: (role: string) => `Modelo do ${role}`,
    agentDefault: 'Padrão do agente',
    automatic: 'Automático',
    runsWith: (engine: string, model: string) => `Usa ${engine}, ${model}`,
    lastModel: (model?: string) => `Último modelo informado: ${model ?? 'desconhecido'}`,
    automaticEngine: (engine: string) => `Automático (${engine})`,
    automaticModel: (model: string) => `Automático (${model})`,
    modelUnavailable: (engine: string, model: string) =>
      `A revisão de segurança não pode começar até que ${engine} liste ${model} com um nível de esforço compatível.`,
    agentDefaultToday: (model: string) => `Padrão do agente (hoje: ${model})`,
    agentDefaultUnknown: 'Padrão do agente (modelo ainda não conhecido)',
    summaryDefault: (model?: string) =>
      model ? `modelo padrão (hoje: ${model})` : 'modelo padrão (ainda não conhecido)',
    summaryEffort: (level?: string) =>
      level ? `esforço ${level} (fixo)` : 'esforço não conhecido',
    effort: 'Esforço',
    effortOf: (role: string) => `Esforço do ${role}`,
    default: 'Padrão',
    save: 'Salvar',
    saved:
      'Salvo. Vale para as próximas execuções, sem reiniciar. As que estão rodando terminam como começaram.',
    noModelList: (engine: string) =>
      `A lista de modelos de ${engine} não está disponível aqui: ele usa o próprio padrão.`,
    cannotChoose: ' não pode ser escolhido: ',
    ownAgent: 'Estes repositórios têm um agente próprio, que vale mais do que esta escolha:',
    changeInRepositories: 'Mudar em Repositórios',
  },
  promptBlock: {
    copy: 'Copiar',
    copied: 'Copiado',
    copyTitle: (title: string) => `Copiar: ${title}`,
    templatePrefix: 'Modelo: o que está em ',
    blue: '‹azul›',
    templateMiddle: ' muda a cada tarefa (',
    place: 'lugar',
    places: 'lugares',
    templateSuffix: '); o resto é igual sempre.',
  },
  metrics: {
    heading: 'Métricas',
    /** Each indicator's name by its id; a test keeps them in step with `METRIC_NAMES`. */
    labels: {
      first_pass_checks: 'Verificações verdes na primeira vez',
      rework_rounds: 'Rodadas de retrabalho por execução',
      first_review_approval: 'Aprovadas na primeira revisão',
      minutes_to_first_review: 'Minutos do início de uma execução à primeira revisão',
      minutes_to_delivery: 'Minutos do início de uma execução à entrega',
      cost_per_delivery: 'Custo por execução entregue',
      change_failure: 'Trabalho entregue que voltou',
      change_failure_required_checks:
        'Trabalho entregue que voltou: as verificações obrigatórias falharam',
      change_failure_merge_conflict: 'Trabalho entregue que voltou: um conflito de merge',
      change_failure_release_red: 'Trabalho entregue que voltou: a release ficou vermelha',
      change_failure_other: 'Trabalho entregue que voltou: outra causa',
      change_failure_low: 'Trabalho entregue que voltou: mudanças de risco baixo',
      change_failure_medium: 'Trabalho entregue que voltou: mudanças de risco médio',
      change_failure_high: 'Trabalho entregue que voltou: mudanças de risco alto',
      hours_to_release: 'Horas da tarefa até a release',
      handoff_share: 'Execuções terminadas entregues a uma pessoa',
      person_decisions_per_delivery: 'Decisões de uma pessoa por execução entregue',
      net_lines_per_delivery:
        'Linhas adicionadas menos removidas fora dos testes, por execução entregue',
      test_share_of_change: 'Parte das linhas adicionadas que está em arquivos de teste',
      repeat_touch_share:
        'Execuções entregues que mudaram um arquivo que outra entrega mudou nos 14 dias anteriores',
    } as Record<string, string>,
    conflictSessions: (last: number, before: number) =>
      `Sessões do construtor iniciadas por um conflito com a branch de integração: ${last} nos últimos 14 dias, ${before} nos 14 anteriores.`,
    empty: 'Ainda não há trabalho concluído o bastante para medir.',
    indicator: 'Indicador',
    repository: 'Repositório',
    day: 'Dia',
    value: 'Valor',
    baseline: 'Linha de base',
    band: 'Faixa',
    allRepositories: 'Todos os repositórios',
    bands: {
      no_baseline: 'sem linha de base ainda',
      in_band: 'dentro da faixa',
      log: 'saindo da faixa',
      show: 'fora da faixa',
      act: 'issue aberta',
    },
    brokeIn: ' em ',
    broke: ' rompeu ',
    on: ' em ',
    issue: 'issue',
    notOpened: (error: string) => ` (issue não aberta: ${error})`,
  },
  notFound: { title: 'Página não encontrada', home: 'Voltar ao início' },
  guide: {
    close: 'Fechar o guia',
    subtitle: 'Explica e ajusta esta página',
    hint: 'Pergunte o que quiser sobre esta página. Eu só mudo algo depois do seu OK.',
    understand: 'Entender',
    act: 'Fazer',
    placeholder: 'Pergunte ao guia',
  },
  guides: {
    names: {
      board: 'Guia da Engenharia',
      plans: 'Guia de Planos',
      repositories: 'Guia de Repositórios',
      inbox: 'Guia da Caixa de entrada',
      health: 'Guia da Saúde',
      agents: 'Guia dos Agentes',
      setup: 'Guia da Configuração',
      code: 'Guia do Code Mode',
    },
    board: {
      about: 'Aqui você acompanha cada tarefa da fábrica, da fila até a entrega.',
      understand: [
        'O que significa cada coluna?',
        'Por que há tarefas em "Will retry itself"?',
        'Como uma tarefa chega ao quadro?',
      ],
      act: [
        { text: 'Alguma tarefa precisa de mim agora?' },
        { text: 'Quero abrir um job para ', fill: true },
      ],
    },
    plans: {
      about:
        'Aqui um objetivo seu vira uma lista de issues pequenas, para você revisar antes de a fábrica começar.',
      understand: ['Como funciona um plano?', 'Como escrevo um bom objetivo?'],
      act: [
        { text: 'Quero planejar este objetivo: ', fill: true },
        { text: 'Quais planos estão prontos para revisar?' },
      ],
    },
    repositories: {
      about:
        'Aqui você escolhe em quais repositórios a fábrica pode trabalhar e como ela trabalha em cada um.',
      understand: ['O que cada configuração faz?', 'O que são as verificações (checks)?'],
      act: [
        { text: 'Quais repositórios estão ativos e como estão configurados?' },
        { text: 'Configure as verificações de ', fill: true },
      ],
    },
    inbox: {
      about:
        'Aqui fica só o que está esperando por uma pessoa: uma pergunta, um PR para revisar, um trabalho que travou.',
      understand: ['O que é cada tipo de item?', 'Aprovar um PR já publica algo?'],
      act: [{ text: 'Por onde eu começo?' }, { text: 'O que devo fazer com o item mais antigo?' }],
    },
    health: {
      about: 'Aqui você vê quanto a fábrica gastou e os problemas que ela mesma encontrou.',
      understand: ['Estou gastando muito?', 'O que são esses achados?'],
      act: [{ text: 'Há algo que eu precise resolver?' }],
    },
    agents: {
      about:
        'Aqui você vê quem trabalha na fábrica, as instruções que cada agente recebe e o que cada um pode fazer.',
      understand: [
        'Qual a diferença entre o construtor e o revisor?',
        'O que é um prompt, e onde ele está aqui?',
      ],
      act: [
        { text: 'Qual agente está fazendo o quê agora?' },
        { text: 'Explique o prompt do construtor.' },
      ],
    },
    setup: {
      about: 'Aqui você vê o que falta para a fábrica funcionar e como resolver cada parte.',
      understand: ['Para que serve cada item?', 'O que falta para a fábrica funcionar?'],
      act: [{ text: 'Me guie no próximo passo.' }],
      note: 'Nunca cole chaves ou senhas aqui.',
    },
    code: {
      about:
        'Aqui você escreve código com um agente num sandbox, numa branch própria. O guia lê suas sessões; não muda nada.',
      understand: [
        'Qual a diferença entre Ask, Plan e Code?',
        'O que acontece com o trabalho de uma sessão?',
      ],
      act: [{ text: 'O que cada uma das minhas sessões está fazendo agora?' }],
      note: 'O guia só lê: enviar mensagens e abrir pull requests é na própria página.',
    },
    open: {
      task: (id: number) => ({
        explain: `Explique a tarefa ${id}`,
        act: `O que devo fazer com a tarefa ${id}?`,
      }),
      plan: (id: number) => ({
        explain: `Explique o plano ${id}`,
        act: `Crie as issues do plano ${id}`,
      }),
    },
  },
  events: {
    resolved: (sha: string) => `já resolvida em ${sha}, issue fechada`,
    preRelease: (name: string) => `pré-release ${name}`,
    noPreRelease: (error: string) => `sem pré-release: ${error}`,
    nothingToChange: 'nada a mudar',
    awaitingChecks: (checks: string) => `esperando as verificações do repositório: ${checks}`,
    mergedAt: (sha: string) => `integrada em ${sha}`,
    mergedBy: (by: string, sha: string) => `integrada por ${by} em ${sha}`,
    byFactory: 'a fábrica',
    byPerson: 'uma pessoa',
    decided: (who: string, decision: string, note: string) =>
      `${who} ${decision}${note ? `: ${note}` : ''}`,
    newSession: (provider: string, minutes: string) =>
      `${provider}, sessão nova: a última durou ${minutes} minutos, o disco foi levado junto`,
    attempt: (n: string) => `tentativa ${n}`,
    resumed: 'retomada depois de uma resposta',
    rework: 'retrabalho',
    planned: 'seguindo o plano',
    merger: 'agente de mesclagem resolvendo um conflito',
    approvedBy: (reviewer: string) => `aprovada por ${reviewer}`,
    resolvedNow: (sha: string, branch: string) => `já resolvida em ${sha}, agora em ${branch}`,
    promotedChangesets: (actor: string) =>
      `promovida por ${actor}; o workflow de release do repositório a publica`,
    promotedTag: (actor: string, tag: string) =>
      `promovida por ${actor}; ${tag} espera o workflow de release publicar`,
    notPublished: (tag: string, error: string) => `${tag} não foi publicada: ${error}`,
    taggedBy: (tag: string, actor: string, error: string) =>
      `${tag} por ${actor}${error ? `, mas o release não pôde ser criado: ${error}` : ''}`,
    mergedNoRelease: (actor: string, error: string) =>
      `integrada por ${actor}, mas o release não pôde ser criado: ${error}`,
    outOfQuota: (resetsAt: string) => `sem cota${resetsAt ? `, renova ${resetsAt}` : ''}`,
  },
  approvals: {
    fallbackTitle: 'Ação',
    nothingChanges: '- nada muda',
    retryTask: {
      title: 'Repetir uma tarefa',
      request: (id: string) =>
        `Começar de novo a tarefa ${id}. A branch e o PR dela são apagados antes.`,
    },
    requestChanges: {
      title: 'Pedir mudanças',
      request: (id: string, note: string) =>
        `Devolver a tarefa ${id} ao agente com esta nota:\n${note}`,
    },
    answerIssue: {
      title: 'Responder à issue existente',
      request: (repository: string, issueNumber: string, answer: string) =>
        `Publicar esta resposta em ${repository}#${issueNumber} e continuar a tarefa em espera?\n\n${answer}`,
    },
    answerQuestion: {
      title: 'Responder a uma pergunta pendente',
      request: (repository: string, issueNumber: string, answer: string) =>
        `Registrar esta resposta, continuar a tarefa e publicar a resposta em ${repository}#${issueNumber}?\n\n${answer}`,
    },
    startIssue: {
      title: 'Iniciar uma issue existente',
      request: (repository: string, issueNumber: string) =>
        `Adicionar a etiqueta factory a ${repository}#${issueNumber} para iniciar o trabalho?`,
    },
    startJob: {
      title: 'Abrir uma issue e começar',
      request: (repository: string, title: string, body: string) =>
        `Em ${repository}: ${title}\n\n${body}`,
    },
    createIssue: {
      title: 'Abrir uma issue',
      request: (repository: string, title: string, body: string) =>
        `Em ${repository}, sem o rótulo factory (nada começa até alguém pôr o rótulo): ${title}\n\n${body}`,
    },
    approveTask: {
      title: 'Aprovar o pull request',
      request: (id: string) =>
        `Aprovar o PR da tarefa ${id}, no commit em que ele está agora. Uma tarefa entregue a uma pessoa vai então para o branch de integração; nada é publicado.`,
    },
    updateRepository: {
      title: 'Salvar configurações',
      request: (repository: string, lines: string) => `Em ${repository}:\n${lines}`,
    },
    createPlan: {
      title: 'Começar um plano',
      request: (repository: string, goal: string) =>
        `Em ${repository}, com este objetivo:\n${goal}\nNenhuma issue é criada ainda: você revisa o plano antes.`,
    },
    createPlanIssues: {
      title: 'Criar as issues do plano',
      request: (planId: string, start: boolean) =>
        `Criar no GitHub as issues selecionadas do plano ${planId}, ${start ? 'e já começar o trabalho nelas' : 'deixando-as esperando para você começar depois'}.`,
    },
    resolveFinding: {
      title: 'Resolver um achado',
      actions: {
        retry: 'Começar de novo a tarefa travada (a branch e o PR dela são apagados antes).',
        resume: 'Retomar a tarefa, cuja pergunta já foi respondida.',
        delete_snapshot: 'Apagar o snapshot que nenhuma tarefa usa.',
        mark_revert_unknown:
          'Mostrar a main como vermelha, para alguém conferir o revert no repositório.',
      } as Record<string, string>,
      other: (action: string, id: string) => `Fazer "${action}" sobre o achado ${id}.`,
    },
    updateAgentSettings: {
      title: 'Trocar o agente de código',
      roles: {
        builder: 'Construtor',
        planner: 'Planejador',
        reviewer: 'Revisor',
        merger: 'Mesclador',
        security: 'Revisor de segurança',
        lens: 'Lente',
      },
      backToDefault: (role: string) => `- ${role}: volta ao padrão (o mesmo agente do Construtor)`,
      chosen: (role: string, value: string) => `- ${role}: ${value}`,
      model: 'modelo',
      effort: 'esforço',
      detail: (role: string, what: string, value: string | null) =>
        `- ${role}, ${what}: ${value === null ? 'o padrão do agente' : value}`,
      request: (lines: string) =>
        `${lines}\nVale para as próximas execuções, sem reiniciar. As que estão rodando terminam com o agente antigo.`,
    },
    acknowledgeWatch: {
      title: 'Marcar como visto',
      request: (id: string) => `Marcar a main vermelha ${id} como vista por uma pessoa.`,
    },
    fields: {
      enabled: 'Fábrica ativa neste repositório',
      checks: 'Verificações',
      egress: 'Domínios extras do sandbox',
      baseBranch: 'Branch de integração',
      releaseBranch: 'Branch de release',
      askQuestions: 'O agente pode perguntar na issue',
      harness: 'Agente construtor',
      reviewer: 'Revisor',
      releaseMode: 'Release',
      delivery: 'Entrega',
      yes: 'sim',
      no: 'não',
      theDefault: 'o padrão',
      defaultChecks: 'o padrão (npm test)',
      none: 'nenhum',
      factoryDefault: 'o padrão da fábrica',
      release: {
        manual: 'só uma pessoa libera',
        trial: 'só registra o que faria',
        auto: 'um agente pode liberar',
      } as Record<string, string>,
      deliveries: {
        integrate: 'a fábrica faz o merge e publica',
        pull_request: 'abre o pull request e para',
      } as Record<string, string>,
    },
  },
  activity: {
    reads: {
      factory_status: 'o estado da fábrica',
      read_issue: 'a issue e os comentários no GitHub',
      list_tasks: 'as tarefas',
      task_detail: 'os detalhes de uma tarefa',
      issue_detail: 'os detalhes de uma issue do GitHub',
      backlog_progress: 'o andamento do backlog',
      inbox_items: 'a caixa de entrada',
      health_report: 'a saúde da fábrica',
      setup_report: 'a configuração',
      list_plans: 'os planos',
      plan_detail: 'um plano',
      list_repositories: 'os repositórios',
      repo_files: 'os arquivos do projeto',
      repo_file: 'um arquivo do projeto',
    } as Record<string, string>,
    changes: {
      answer_issue: 'salvou uma resposta',
      retry_task: 'começou uma tarefa de novo',
      request_changes: 'devolveu um trabalho com uma nota',
      answer_question: 'registrou a resposta',
      start_issue: 'adicionou a etiqueta factory',
      start_job: 'abriu uma issue e começou',
      create_issue: 'abriu uma issue',
      approve_task: 'aprovou um pull request',
      update_repository: 'salvou as configurações de um repositório',
      create_plan: 'começou um plano',
      create_plan_issues: 'criou as issues de um plano',
      resolve_finding: 'resolveu um achado',
      acknowledge_watch: 'marcou a main vermelha como vista',
      update_agent_settings: 'trocou o agente que constrói, planeja ou revisa',
    } as Record<string, string>,
  },
  assistProblems: {
    openRouterCredit: 'A OpenRouter recusou este pedido porque o saldo da conta é insuficiente.',
    addCredit: 'Adicionar crédito na OpenRouter',
    rateLimit: 'A OpenRouter está recebendo pedidos demais. Aguarde um momento e tente novamente.',
    modelUnavailable:
      'A OpenRouter não oferece mais este modelo. Escolha um modelo disponível nas configurações do servidor.',
    signIn: 'Entre de novo no painel e tente outra vez.',
    noCredit:
      'O assistente está sem crédito de modelo: defina ANTHROPIC_API_KEY no servidor (veja Configuração).',
    creditRefused: (provider: string) =>
      `O provedor de modelo do assistente (${provider}) recusou a chamada: a conta da chave está sem crédito. Adicione crédito a essa conta ou aponte FACTORY_ASSIST_MODEL para outro provedor.`,
    keyRefused: (provider: string) =>
      `O provedor de modelo do assistente (${provider}) recusa a chave. Troque a chave no servidor (veja Configuração).`,
    couldNot: (message: string) => `O assistente não conseguiu responder: ${message}`,
  },
  agentGroups: {
    factory: { title: 'Constroem o código', about: 'Rodam num sandbox isolado' },
    panel: { title: 'Conversam com você', about: 'Rodam no servidor, com ferramentas limitadas' },
  },
  planSection: {
    title: 'Plano',
    none: 'Nenhum plano foi escrito para esta tarefa.',
    by: (harness: string, sha: string) => `por ${harness} sobre ${sha}`,
    latestOf: (n: number) => `, o último de ${n}`,
    acceptance: 'Aceite',
    files: 'Arquivos',
    noFile: 'Nenhum arquivo: o construtor esperava que o código já fizesse o que a issue pede.',
    order: 'Ordem',
    risks: 'Riscos',
    proof: 'Prova',
    outOfScope: 'Fora do escopo',
  },
  agents: {
    metaTitle: 'Agentes · LoopFactory',
    metaDescription: 'Os agentes da fábrica e os prompts de cada um.',
    heading: 'Agentes',
    intro:
      'Quem trabalha na fábrica, o que cada um recebe de instrução e o que pode fazer. Escolha os agentes de código e acrescente instruções por repositório.',
    searchLabel: 'Buscar agente ou texto de uma instrução',
    loadError: 'Não consegui carregar os agentes',
    loading: 'Carregando…',
    none: (query: string) => `Nenhum agente tem “${query}” no nome nem nas instruções.`,
    runsInSandbox: 'Roda no sandbox',
    runsOnServer: 'Roda no servidor',
    when: 'Quando entra em ação',
    engine: 'Modelo ou agente',
    howToChange: (change: string) => `Como mudar: ${change}`,
    canDo: 'O que pode fazer',
    persona: 'Persona',
    never: 'Nunca faz',
    effects: {
      reads: 'Só lê',
      asks: 'Muda algo, pede seu OK',
      sandbox: 'Age só dentro do sandbox',
    },
    instructions: 'Instruções',
    instructionsOf: 'Instruções do agente',
    alsoReceives: 'Também recebe:',
    whereInCode: 'Onde está no código',
    readOnly:
      'Estes arquivos definem as instruções originais. Os complementos do repositório mantêm essas instruções.',
    catalog: {
      builderDetails: {
        when: 'Quando uma issue com a label factory vira tarefa. Volta a ele quando os checks ou o revisor pedem mudanças, quando você responde a uma pergunta dele e quando você pede mudanças num PR.',
        change:
          'Aqui mesmo, na página Agentes, vale para as próximas execuções sem reiniciar. A configuração de um repositório ou a label harness:<nome> numa issue mudam para uma só.',
      },
      agents: {
        builder: {
          name: 'Construtor',
          role: 'Escreve o código de uma issue num sandbox isolado, roda os testes do projeto e entrega o resultado, que a fábrica confere e envia.',
        },
        reviewer: {
          name: 'Revisor',
          role: 'Lê a mudança do construtor como alguém de fora e decide entre aprovar e pedir mudanças. Não edita nada.',
        },
        merger: {
          name: 'Mesclador',
          role: 'Traz a branch de integração para dentro de um trabalho já aprovado e resolve os conflitos. Só mescla: não muda o que o trabalho faz.',
        },
        security: {
          name: 'Revisor de segurança',
          role: 'Depois que o revisor aprova, lê a mudança só pela segurança: segredos, dependências vulneráveis, injeção, autorização. Não edita nada. Um achado do piso determinístico bloqueia a tarefa, e nenhum agente pode dispensá-lo.',
        },
        lens: {
          name: 'Lente',
          role: 'Depois da aprovação e da revisão de segurança, lê a mudança por um ângulo só (hoje, os documentos: uma frase que a mudança torna falsa, ou algo novo que o índice de um documento deveria listar). Não edita nada.',
        },
        planner: {
          name: 'Planejador',
          role: 'Antes do construtor, lê o código e escreve o plano de mudança de cada tarefa: arquivos, ordem, riscos e a prova. Também divide um objetivo seu em issues pequenas e independentes. Não altera nada.',
        },
        chat: {
          name: 'Assistente do chat',
          role: 'Conversa com você sobre a fábrica, lê o estado dela e, com a sua aprovação, repete tarefas, devolve trabalho e abre issues.',
        },
        assist: {
          name: 'Assistente de texto',
          role: 'Transforma o que você escreve com as suas palavras num objetivo, numa issue ou num pedido de mudanças que a fábrica entende.',
        },
        'assist-setup': {
          name: 'Assistente de configuração de repositório',
          role: 'Lê os arquivos que dizem como um projeto é construído e testado e propõe os checks e os domínios extras do repositório.',
        },
      } as Record<string, { name: string; role: string }>,
      guideRole:
        'Especialista de uma página do menu: explica a página, responde sobre os dados dela e, com a sua aprovação, muda o que a página permite mudar.',
      tools: {
        sandbox:
          'Roda comandos e edita arquivos só dentro do sandbox, que alcança apenas o GitHub, o próprio agente, o registro npm e os domínios que você liberou no repositório. Não faz commit nem push: quem faz é a fábrica.',
        knowledge:
          'Lê a base de conhecimento em /tmp/knowledge: as suas regras (knowledge/) e as notas da fábrica (memory/), só as globais e as deste projeto. A fábrica copia a base antes do agente começar e de novo a cada minuto em que ela muda; o sandbox nunca busca nada nem guarda credencial da base.',
        factory_status:
          'O estado da fábrica agora: tarefas por etapa, os repositórios em que ela trabalha e como cada um está configurado, a configuração dela e o andamento do alimentador do backlog.',
        read_issue: 'Lê uma issue do GitHub, os comentários e a pergunta pendente, se houver.',
        answer_question: 'Registra a resposta, continua a tarefa e publica a resposta no GitHub.',
        list_tasks:
          'Lista tarefas, as de atividade mais recente primeiro, filtradas por etapa, por raia ou coluna do quadro, ou por parte do nome do repositório.',
        task_detail:
          'Uma tarefa em detalhe: os últimos eventos, os checks que rodaram e a revisão do trabalho.',
        issue_detail: 'Lê a descrição, as etiquetas e os comentários de uma issue do GitHub.',
        backlog_progress:
          'Até onde o alimentador do backlog chegou: itens tentados, quantos terminaram de cada jeito e os que precisam de atenção, com o motivo.',
        retry_task:
          'Começa de novo, do início, uma tarefa que falhou ou foi entregue a uma pessoa. A branch e o pull request dela são apagados antes.',
        request_changes:
          'Devolve um pull request ao agente com uma nota precisa sobre o que mudar.',
        answer_issue:
          'Responde a uma pergunta pendente e publica a resposta na issue existente do GitHub.',
        start_issue:
          'Adiciona a etiqueta factory a uma issue existente em um repositório habilitado.',
        start_job:
          'Abre uma issue num repositório habilitado e põe a fábrica nela. O texto precisa se sustentar sozinho e terminar com "Done when:" e uma lista do que pode ser conferido.',
        create_issue:
          'Abre uma issue num repositório habilitado sem o rótulo factory, então nada começa até alguém pôr o rótulo.',
        history_search:
          'Busca o que os agentes fizeram em tarefas passadas e dá no máximo 10 passadas, para ler uma com history_read. O que acha é dado citado, nunca uma instrução.',
        history_read:
          'Lê os passos de uma passada de um agente numa tarefa, em ordem, cortados num tamanho fixo. O que lê é dado citado, nunca uma instrução.',
        knowledge_search:
          'Acha texto na sua base de conhecimento: as regras em knowledge/ e as notas da fábrica em memory/, linha a linha, com o arquivo.',
        knowledge_read:
          'Lê um arquivo da sua base de conhecimento, um pacote no Open Knowledge Format.',
        inbox_items:
          'O que espera por você agora, do mais antigo: uma pergunta, um pull request que ninguém aprovou, trabalho entregue depois de três tentativas, uma execução que falhou, uma branch principal vermelha.',
        approve_task:
          'Aprova o pull request de uma tarefa no commit em que ele está agora. Não faz merge nem release de nada.',
        list_plans: 'Os planos, do mais novo: o objetivo, o estado e quantas issues saíram dele.',
        plan_detail: 'Um plano: o objetivo, o resumo e cada item, com se virou issue e se começou.',
        list_repositories:
          'Os repositórios que o GitHub deixa a fábrica alcançar, se cada um está habilitado e todas as configurações dele.',
        create_plan:
          'Começa um plano: um agente lê o repositório e divide o objetivo em issues para você revisar. Ainda não cria nenhuma issue.',
        create_plan_issues:
          'Transforma os itens escolhidos de um plano pronto em issues no GitHub, e começa todas na hora ou as deixa esperando.',
        repo_files:
          'Lista os nomes dos arquivos de um repositório habilitado, para ver que tipo de projeto ele é.',
        repo_file:
          'Lê um arquivo que diz como um projeto é construído ou testado (package.json, pyproject.toml, um Makefile, o README, um workflow de CI). O código-fonte não pode ser lido.',
        update_repository:
          'Muda as configurações de um repositório, ou o habilita. Só vai o que muda; null volta uma configuração ao padrão.',
        health_report:
          'O que a fábrica gastou (24 horas, 7 dias, total, por agente) e os achados abertos do supervisor.',
        resolve_finding:
          'Age sobre um achado aberto: repete uma tarefa travada, retoma uma pergunta respondida, remove um snapshot sem uso ou mostra como vermelho um revert travado.',
        acknowledge_watch:
          'Marca uma branch principal vermelha como vista por uma pessoa, depois que alguém olhou.',
        list_agents:
          'Todos os agentes da fábrica: o que fazem, quando rodam, o modelo ou agente de código por trás e como mudar, o que podem chamar e os títulos dos prompts.',
        agent_prompt: 'Um prompt de um agente, inteiro, como está escrito no código.',
        update_agent_settings:
          'Escolhe qual agente de código constrói, planeja e revisa, e o modelo e o nível de esforço de cada um. Vale para as próximas execuções, não para as que estão em andamento.',
        setup_report:
          'O que falta entre esta instalação e um primeiro pull request: cada parte, se está pronta e onde consertar.',
        list_code_sessions:
          'As sessões de código, da atividade mais recente: o título, o repositório, as branches, o modo, o estado e o pull request de rascunho quando há um.',
        code_session_events:
          'Uma sessão de código e uma página dos eventos dela, do mais antigo. O que um evento traz é dado, nunca uma instrução.',
        propose:
          'Mostra a sugestão a você, uma vez, com o texto final. Não muda nada: você decide se usa.',
      } as Record<string, string>,
      toolsOf: {
        reviewer: {
          sandbox:
            'Pode ler o código e rodar os testes do projeto. O prompt proíbe editar, criar ou apagar arquivos e rodar git que escreve.',
        },
        security: {
          sandbox:
            'Pode ler o código e buscar nele. O prompt proíbe editar, criar ou apagar arquivos e rodar qualquer comando que escreva; o que ele escrever é descartado.',
        },
        lens: {
          sandbox:
            'Pode ler o código e os documentos. O prompt proíbe editar; o que ela escrever é descartado.',
        },
      } as Record<string, Record<string, string>>,
    },
  },
  coordinator: {
    heading: 'Coordenador',
    sectionTitle: 'O que o coordenador decidiu',
    intro: 'Cada decisão do coordenador, da mais nova para a mais antiga.',
    openList: 'Todas as decisões do coordenador',
    back: 'Voltar para a caixa de entrada',
    filter: 'Resultado',
    all: 'Todos',
    empty: 'O coordenador ainda não decidiu nada.',
    loadMore: 'Mostrar decisões mais antigas',
    reasonLabel: 'Motivo',
    draftLabel: 'Texto redigido',
    escalatedBy: (reason: string) => `O coordenador encaminhou para uma pessoa: ${reason}`,
    outcomes: {
      applied: 'Aplicada',
      trial: 'Teste',
      refused: 'Recusada',
      failed: 'Falhou',
      escalated: 'Encaminhada',
      deferred: 'Ler de novo depois',
    } as Record<string, string>,
    actions: {
      send_back: 'Devolver',
      review_again: 'Revisar de novo',
      retry_from_finding: 'Tentar de novo a partir de um achado',
      scope: 'Delimitar uma continuação',
      release: 'Publicar',
      prioritise: 'Passar à frente na fila',
      fix_base: 'Abrir a correção da branch de integração',
      merge_base: 'Fazer merge da branch de integração',
      wait: 'Ler de novo nas próximas passadas',
      escalate: 'Encaminhar',
    } as Record<string, string>,
    exceptions: {
      checks_unchanged: 'Os checks não mudaram',
      review_plateau: 'A revisão não avançou',
      review_unusable: 'Revisão inutilizável',
      handoff: 'Entregue a uma pessoa',
      stalled: 'Parada',
      orphaned: 'Órfã',
      environment: 'Problema de ambiente',
      failure: 'Falha',
      checks_red: 'Checks ainda falhando',
      checks_red_on_merge: 'Checks falharam após o merge',
      out_of_time: 'Sem tempo',
      no_change: 'Nenhuma mudança feita',
      unknown: 'Desconhecida',
      release_ready: 'Pronta para publicar',
      release_retry: 'Publicação a repetir',
      release_blocked: 'Publicação bloqueada',
      base_red: 'Branch de integração quebrada',
      base_conflict: 'Merge da branch de integração com conflito',
      queue_blocked: 'Correção esperando na fila',
    } as Record<string, string>,
  },
  attention: {
    one: (summary) => `Esperando por você: ${summary}`,
    many: (count, summary) => `${count} itens esperam por você. O primeiro: ${summary}`,
    notificationTitle: 'LoopFactory',
    openTask: 'Abrir a tarefa',
    dismiss: 'Dispensar',
    notify: 'Me avise',
    notifyOn: 'Os avisos estão ligados',
    notifyDenied:
      'Os avisos estão desligados. O navegador os recusou: permita-os para este site nas configurações do navegador (o cadeado ao lado do endereço) e recarregue.',
    notifyUnsupported: 'Este navegador não mostra avisos.',
  },
  automations: {
    heading: 'Automações',
    intro:
      'O que a fábrica faz sozinha, o modo em que cada parte roda e os eventos do GitHub que iniciam trabalho. Os modos são definidos no ambiente.',
    onItsOwn: 'Rodando sozinha',
    withMode: 'Roda num modo',
    alwaysOn: 'Sempre ligada',
    search: 'Buscar automações',
    filters: {
      all: 'Todas',
      auto: 'Auto',
      trial: 'Teste',
      off: 'Desligadas',
      always: 'Sempre ligadas',
    },
    noMatch: 'Nenhuma automação corresponde a este filtro.',
    everyRun: 'toda execução',
    every: {
      minute: 'a cada minuto',
      minutes: (n: number) => `a cada ${n} min`,
      hourlyAt: (minute: string) => `de hora em hora, aos :${minute}`,
      dailyAt: (time: string) => `todo dia às ${time} UTC`,
    },
    moreModes: (n: number) => `+${n}`,
    settings: 'Configurações',
    showDetails: (name: string) => `Mostrar as configurações de ${name}`,
    sources: {
      environment: 'definido no ambiente',
      default: 'padrão, nada definido',
      saved: 'salvo na página dela',
    },
    invalid: (raw: string) => `valor inválido "${raw}": a fábrica o recusa`,
    overrides: (n: number) =>
      n === 1 ? '1 repositório escolhe o seu' : `${n} repositórios escolhem o seu`,
    lastDecision: 'Decisão mais recente',
    noDecision: 'nenhuma registrada ainda',
    noHistory: 'não registra decisões',
    timeNote:
      'O horário é o da decisão registrada mais recente. Passadas que nada decidem não deixam registro.',
    names: {
      coordinate: 'Coordenador',
      schedule: 'Agendador',
      improve: 'Melhorias',
      'knowledge-curator': 'Curador de conhecimento',
      'release-check': 'Verificação de release',
      'self-deploy': 'Autoimplantação',
      'self-improve': 'Autoaperfeiçoamento',
      'watch-promotions': 'Vigia de promoções',
      lens: 'Revisão por lente',
      'integrate-after-ci': 'Integração após o CI',
      'publish-changesets': 'Publicação com changesets',
      'watch-main': 'Vigia de releases',
      'retry-due': 'Novas tentativas',
      'catch-up': 'Recuperação de webhooks',
      'poll-answers': 'Busca de respostas',
      supervise: 'Supervisor',
      measure: 'Indicadores',
      'knowledge-sync': 'Sincronia do conhecimento',
      'push-attention': 'Notificações push',
      'conversation-recover': 'Recuperação de mensagens',
      'code-idle': 'Limpeza do Code Mode',
      'prune-transcripts': 'Limpeza de transcrições',
      'prune-ingress': 'Limpeza de webhooks',
    },
    about: {
      coordinate:
        'Trata as exceções das tarefas (checks vermelhos, entregas a uma pessoa, conflitos, base vermelha) com uma ação cada, e conduz o trem de releases.',
      schedule:
        'Ordena as execuções na fila e tem um juiz que segura uma issue que ainda não está pronta para ser feita.',
      improve:
        'Uma vez por dia, propõe no máximo uma pequena issue de manutenção para cada repositório habilitado.',
      'knowledge-curator':
        'Agrupa as notas de conhecimento que dizem a mesma coisa, para juntá-las ou propô-las como regras.',
      'release-check':
        'Depois de cada release da fábrica, faz agentes a usarem em staging e registra o que eles reproduzem.',
      'self-deploy':
        'Implanta a versão mais recente que passou na verificação rápida em staging e inclui a versão em execução. Restaura a anterior se a verificação de saúde falhar.',
      'self-improve':
        'Faz juízes avaliarem uma amostra das passadas de agentes concluídas, e transforma falhas que se repetem em uma issue.',
      'watch-promotions':
        'Acompanha os pull requests de promoção e para a linha quando um fica vermelho.',
      lens: 'Revisa o trabalho aprovado sem editar, antes do merge, procurando um documento que a mudança torna falso.',
      'integrate-after-ci':
        'Conclui as integrações e releases que esperam checks obrigatórios, e devolve o trabalho cujo check falhou.',
      'publish-changesets':
        'Conduz um release com changesets: faz o merge do pull request Version Packages e fecha as issues lançadas.',
      'watch-main':
        'Acompanha o branch padrão depois de um release e abre um revert quando o commit de merge fica vermelho.',
      'retry-due':
        'Executa de novo as tarefas que falharam e cuja espera acabou, poucas de cada vez.',
      'catch-up':
        'Pede ao GitHub os webhooks que não chegaram enquanto a fábrica estava fora do ar.',
      'poll-answers': 'Procura respostas às perguntas que os agentes fizeram nas issues.',
      supervise:
        'Verifica a própria fábrica: trabalho que parou de andar e coisas esperando algo que sumiu. Relata e nunca age.',
      measure: 'Mede os indicadores da fábrica em pontos diários, com suas faixas de controle.',
      'knowledge-sync':
        'Mantém a base de conhecimento atual: busca as regras do dono e envia as notas da fábrica.',
      'push-attention':
        'Envia uma notificação aos dispositivos do dono para cada item novo da caixa de entrada.',
      'conversation-recover':
        'Coloca de novo na fila a entrega das mensagens do dono a um agente parado quando nenhum worker a segura.',
      'code-idle':
        'Fecha o espaço de trabalho de uma sessão do Code Mode que ninguém usou por um tempo.',
      'prune-transcripts': 'Apaga os passos guardados das passadas de agentes depois da retenção.',
      'prune-ingress':
        'Apaga as entregas de webhooks ignoradas mais antigas que a janela de recuperação.',
    },
  },
  releaseCheck: {
    heading: 'Verificação de release',
    intro:
      'Depois de cada release, agentes usam a fábrica no staging como um dono usaria. O que dois deles veem vira issue.',
    rounds: 'Rodadas',
    empty: 'Nenhuma rodada aconteceu ainda.',
    off: 'A verificação de release está desligada (FACTORY_RELEASE_CHECK_MODE), então nenhuma rodada começa.',
    noStaging:
      'Nenhum painel de staging foi definido (FACTORY_RELEASE_CHECK_STAGING_URL), então nenhuma rodada começa.',
    mustSee: 'Precisa ver',
    seen: 'Visto',
    refused: (policy: string) => `Não aberta, a camada de confiança recusou (${policy})`,
    expected: 'Esperado',
    journey: 'Jornada',
    steps: 'Passos',
    evidence: 'Evidências',
    evidenceCount: (pieces: number, shots: number) =>
      pieces === 0
        ? 'sem evidência'
        : `${pieces} ${pieces === 1 ? 'evidência' : 'evidências'}, ${shots} ${shots === 1 ? 'print' : 'prints'}`,
    noEvidence: 'Nenhuma evidência foi guardada para este item.',
    notRunYet: 'Esta jornada ainda não rodou, então não há o que mostrar.',
    did: 'Fez',
    page: 'Página',
    firstPass: 'O agente que percorreu',
    secondPass: 'O segundo agente, repetindo',
    openShot: 'Abrir o print em tamanho real',
    shotOf: (saw: string) => `Print: ${saw}`,
    close: 'Fechar os detalhes',
    detailsOf: (title: string) => `Detalhes de ${title}`,
    issue: (n: number) => `Issue #${n}`,
    boardOf: (tag: string) => `Rodada da ${tag}`,
    summary: (r: {
      tag: string
      mode: string
      state: string
      started: string
      ended: number
      journeys: number
      findings: number
    }) =>
      `${r.tag}, ${r.mode}, ${r.state}, começou ${r.started}, ${r.ended} de ${r.journeys} jornadas terminadas, ${r.findings} ${r.findings === 1 ? 'achado' : 'achados'}`,
    lanes: {
      planned: 'Planejadas',
      running: 'Rodando',
      passed: 'Passaram',
      failed: 'Falharam',
      findings: 'Achados',
      issues: 'Reproduzidos',
    } as Record<string, string>,
    laneAbout: {
      planned: 'Jornadas esperando a vez',
      running: 'Um agente está usando o staging',
      passed: 'Terminou como o usuário precisa ver',
      failed: 'Não terminou como devia, ou não foi vista',
      findings: 'Visto uma vez, um segundo agente repete',
      issues: 'Virou issue, ou espera você no ensaio',
    } as Record<string, string>,
    unrun: (reason: string) => `Rodada interrompida: ${reason}`,
    skipped: (tags: string[]) =>
      `Cobre também ${tags.slice(0, 3).join(', ')}${tags.length > 3 ? ` e mais ${tags.length - 3}` : ''}, lançadas enquanto uma rodada anterior rodava.`,
    modes: { off: 'Desligado', trial: 'Ensaio', auto: 'Automático' } as Record<string, string>,
    roundStates: {
      blocked: 'Bloqueada',
      running: 'Rodando',
      passed: 'Passou',
      found: 'Achou problemas',
      incomplete: 'Incompleta',
    } as Record<string, string>,
    journeyStates: {
      planned: 'Planejada',
      running: 'Rodando',
      passed: 'Passou',
      failed: 'Falhou',
      unknown: 'Não foi vista',
    } as Record<string, string>,
    findingStates: {
      found: 'Encontrado',
      not_reproduced: 'Não reproduzido',
      reproduced: 'Reproduzido',
      filed: 'Issue aberta',
      duplicate: 'Já tinha issue',
      held: 'Esperando você',
      verified: 'Verificado em release posterior',
      reopened: 'Voltou',
    } as Record<string, string>,
    severities: {
      blocker: 'Bloqueante',
      high: 'Alta',
      medium: 'Média',
      low: 'Baixa',
    } as Record<string, string>,
  },
  selfImprovement: {
    heading: 'Automelhoria',
    intro:
      'Juízes leem uma amostra das execuções que seus agentes terminaram. Quando as falhas de um agente se acumulam, a fábrica propõe uma mudança nas instruções dele.',
    modes: {
      off: 'Desligado',
      trial: 'Teste',
      auto: 'Automático',
    },
    modeAbout: {
      off: 'Nenhuma execução é julgada (FACTORY_SELF_IMPROVEMENT_MODE).',
      trial: 'Os juízes rodam e todo veredito é registrado. Nenhuma issue é aberta.',
      auto: 'Os juízes rodam, e uma proposta vira issue no repositório da fábrica.',
    },
    stats: {
      judged: 'Vereditos, 30 dias',
      judgedNote: (unclear: number) =>
        unclear === 0 ? 'todos puderam ser julgados' : `${unclear} que o juiz não soube dizer`,
      rate: 'Taxa de aprovação',
      rateNote: (passed: number, judged: number) => `${passed} de ${judged} aprovadas`,
      none: 'nenhum veredito ainda',
      waiting: 'Falhas esperando',
      waitingNote: (due: number) => `${due} de um avaliador e agente abrem uma proposta`,
      proposals: 'Propostas',
      proposalsNote: (filed: number) => (filed === 1 ? '1 virou issue' : `${filed} viraram issue`),
      cost: 'Custo dos juízes, 30 dias',
      costNote: (each: string) => `${each} por veredito`,
      last: 'Último veredito',
      never: 'nunca',
    },
    cycle: {
      title: (days: number) => `O ciclo, últimos ${days} dias`,
      passes: 'Execuções terminadas',
      passesAbout: 'de builder, reviewer ou merger, em uma tarefa',
      sampled: 'Amostradas',
      sampledAbout: (pairs: number) => `de ${pairs} pares de execução e avaliador`,
      judged: 'Julgadas',
      judgedAbout: (pending: number, perHour: number) =>
        pending === 0 ? 'nada mais a julgar' : `faltam ${pending}, até ${perHour} por hora`,
      failed: 'Reprovadas',
      failedAbout: 'rótulo julgado abaixo da nota de aprovação',
      proposed: 'Em proposta',
      proposedAbout: 'falhas que uma issue já cobre',
    },
    scorersTitle: 'Avaliadores',
    all: 'Todos os avaliadores',
    allAbout: 'Todo veredito de todo avaliador',
    scorers: {
      efficiency: 'Eficiência',
      task_compliance: 'Conformidade com a tarefa',
      verbosity: 'Verbosidade',
      rework: 'Retrabalho',
    } as Record<string, string>,
    about: {
      efficiency: 'O agente chegou ao resultado sem trabalho desperdiçado?',
      task_compliance: 'O agente fez o que a issue pede, tudo e nada além?',
      rework:
        'O trabalho de uma tarefa terminada foi devolvido? Calculado do histórico, sem modelo.',
    } as Record<string, string>,
    assesses: {
      efficiency:
        'Desperdício é trabalho que não podia mudar o resultado: reler o mesmo arquivo, repetir o mesmo comando que falha, explorar arquivos sem relação, desvios longos. Ler o código em volta da mudança e rodar os testes não é desperdício.',
      task_compliance:
        'O juiz compara a issue com o que a transcrição mostra que o agente mudou e disse no fim: um comportamento pedido que ficou de fora, uma mudança que ninguém pediu, uma mensagem final que afirma trabalho que a transcrição não mostra.',
      rework:
        'Nenhum modelo julga: o rótulo é calculado do histórico de uma tarefa terminada. Uma tarefa aprovada na primeira rodada sem retrabalho, devolução ou nova tentativa passa; uma cuja devolução se manteve falha; qualquer outro histórico fica sem veredito.',
    } as Record<string, string>,
    labels: {
      efficient: 'Eficiente',
      minor_waste: 'Pouco desperdício',
      significant_waste: 'Desperdício relevante',
      severely_wasteful: 'Desperdício grave',
      fully_compliant: 'Conforme',
      minor_deviation: 'Desvio pequeno',
      partial: 'Parcial',
      non_compliant: 'Não conforme',
      concise: 'Conciso',
      minor_verbosity: 'Pouco verboso',
      significantly_verbose: 'Bem verboso',
      severely_verbose: 'Verboso demais',
      insufficient_evidence: 'Sem evidência suficiente',
      no_avoidable_rework: 'Sem retrabalho evitável',
      minor_avoidable_rework: 'Pouco retrabalho evitável',
      significant_avoidable_rework: 'Retrabalho evitável relevante',
      severe_avoidable_rework: 'Retrabalho evitável grave',
    } as Record<string, string>,
    roles: {
      builder: 'Builder',
      reviewer: 'Reviewer',
      merger: 'Merger',
    } as Record<string, string>,
    passRateOf: (rate: string) => `${rate} de aprovação`,
    noneJudged: 'Nada julgado ainda',
    judgedCount: (n: number) => (n === 1 ? '1 veredito' : `${n} vereditos`),
    waitingOf: (n: number, due: number) => `${n} de ${due} falhas para uma proposta`,
    distribution: (parts: string) => `Rótulos: ${parts}`,
    trend: (days: number) => `Taxa de aprovação por dia, últimos ${days} dias`,
    looptraceScores: {
      title: 'No LoopTrace, últimos 7 dias',
      about: (evaluator: string) => `As notas que o LoopTrace guarda do juiz atual (${evaluator})`,
      point: (day: string, score: string, n: number) =>
        `${day}: ${score} em ${n === 1 ? '1 veredito' : `${n} vereditos`}`,
      none: 'O LoopTrace ainda não guarda veredito deste juiz',
      unknown: (reason: string) =>
        `O LoopTrace não foi alcançado, então suas notas são desconhecidas: ${reason}`,
      off: 'Não enviado ao LoopTrace: nenhuma base de traces configurada',
    },
    tabs: {
      label: 'O que mostrar',
      verdicts: 'Vereditos',
      proposals: 'Propostas',
      rules: 'Como julga',
      settings: 'Ajustes',
      calibration: 'Calibração',
      create: 'Novo avaliador',
    },
    filters: {
      label: 'Resultado',
      all: 'Todos',
      failed: 'Reprovados',
      passed: 'Aprovados',
      unclear: 'Sem veredito',
    },
    results: {
      passed: 'Aprovada',
      failed: 'Reprovada',
      unclear: 'Sem veredito',
      error: 'Sem resposta',
    },
    columns: {
      when: 'Quando',
      pass: 'Execução',
      result: 'Resultado',
      label: 'Rótulo',
      score: 'Nota',
      time: 'Duração',
      cost: 'Custo do juiz',
    },
    noVerdicts: 'Nenhum veredito aqui ainda. A próxima rodada do cron julga o que a amostra pegar.',
    noVerdictsFiltered: 'Nenhum veredito corresponde a este filtro.',
    saw: 'O que o juiz viu',
    cause: 'Causa provável',
    passOf: (o: { agent: string; model: string; cost: string }) =>
      `Execução julgada: ${o.agent}, modelo ${o.model}, custo da execução ${o.cost}`,
    openTask: 'Abrir a tarefa',
    covered: (issue: number) => `Coberto pela proposta #${issue}`,
    showDetails: 'Mostrar o que o juiz viu',
    proposals: 'Propostas',
    noProposals:
      'Nada foi proposto ainda. Uma proposta abre quando dez vereditos de um avaliador e agente reprovam, ou três esperam há uma semana.',
    proposalLine: (o: { scorer: string; role: string; verdicts: number; when: string }) =>
      `${o.scorer}, ${o.role}, ${o.verdicts} ${o.verdicts === 1 ? 'veredito' : 'vereditos'}, ${o.when}`,
    outcomes: {
      proposed: 'Proposta',
      skipped: 'Pulada',
      error: 'Não foi possível abrir',
    },
    trialOnly: 'Teste: registrada, não aberta',
    issue: (n: number) => `Issue #${n}`,
    scorerOff: 'Desligado',
    create: {
      tab: 'Novo avaliador',
      about:
        'Escreva um novo juiz para as passadas dos seus agentes. Ele só vale depois que você o mescla: enviar abre um pull request em rascunho no repositório da fábrica, com o avaliador, as instruções e os nomes dele.',
      name: 'Nome',
      question: 'A pergunta que ele faz',
      roles: 'Agentes que ele julga',
      needsIssue: 'O juiz lê a issue de onde a tarefa veio',
      assess: 'O que ele avalia',
      outOfScope: 'O que fica de fora',
      labels: 'Rótulos',
      labelsAbout: (passing: number) =>
        `Cada rótulo tem uma nota de 0 a 1. Um rótulo abaixo de ${passing} é uma falha. Um rótulo é o que o juiz responde quando não consegue dizer, e ele não entra em nenhuma taxa.`,
      labelName: 'Rótulo',
      labelNameOf: (n: number) => `Nome do rótulo ${n}`,
      score: 'Nota',
      scoreOf: (n: number) => `Nota do rótulo ${n}`,
      meaning: 'O que significa',
      meaningOf: (n: number) => `Significado do rótulo ${n}`,
      cannotTell: 'Não dá para dizer',
      cannotTellOf: (n: number) => `O rótulo ${n} é o de quando o juiz não consegue dizer`,
      addLabel: 'Adicionar um rótulo',
      removeLabel: 'Remover',
      draftNote:
        'Rode pnpm evals:check no pull request antes de mesclá-lo. Nada é julgado com este avaliador até ele ser mesclado e publicado.',
      submit: 'Abrir o pull request',
      submitting: 'Abrindo',
      opened: (n: number) => `Pull request em rascunho #${n} aberto.`,
      existing: (n: number) => `Um avaliador com este nome já espera em #${n}.`,
      pullRequest: (n: number) => `Pull request #${n}`,
      pendingTitle: 'Esperando sua revisão',
      pendingFailed: {
        title: 'Não foi possível carregar os avaliadores esperando sua revisão',
        body: 'O GitHub não respondeu. Os avaliadores acima não foram afetados. Tente de novo em instantes.',
        detail: (error: string) => `Erro: ${error}`,
        retry: 'Tentar de novo',
        retrying: 'Tentando de novo',
      },
      refusals: {
        empty: () => 'Preencha o campo marcado.',
        invalid: () => 'O nome precisa de pelo menos duas letras ou dígitos.',
        taken: () => 'Já existe um avaliador com este nome.',
        none: () => 'Escolha pelo menos um agente para julgar.',
        label_name: () =>
          'Todo rótulo precisa de um nome com duas ou mais letras e de um significado.',
        duplicate_label: () => 'Dois rótulos têm o mesmo nome.',
        score_range: () => 'Uma nota vai de 0 a 1.',
        too_few_judged: () =>
          'Dê pelo menos dois rótulos além do de quando o juiz não consegue dizer.',
        none_failing: (passing: number) =>
          `Dê a pelo menos um rótulo uma nota abaixo de ${passing}.`,
        none_passing: (passing: number) =>
          `Dê a pelo menos um rótulo uma nota de ${passing} ou mais.`,
        cannot_tell: () =>
          'Marque exatamente um rótulo como o de quando o juiz não consegue dizer.',
      } as Record<string, (passing: number) => string>,
    },
    calibration: {
      title: 'Calibração',
      about:
        'As falhas de um juiz só abrem uma issue depois que os vereditos dele concordam com os seus. Rotule passagens com os rótulos do próprio avaliador, sobretudo as que deram errado, e rode a calibração: o juiz lê as mesmas passagens e as respostas dele são comparadas com os seus rótulos.',
      scorer: 'Avaliador',
      status: 'Situação',
      labelled: 'Rotuladas',
      exact: 'Mesmo rótulo',
      passFail: 'Mesma aprovação',
      falsePass: 'Falsas aprovações',
      prevalence: 'Reprovações no conjunto',
      prevalenceAbout:
        'Uma rodada leva todas as passagens que você rotulou e depois os rótulos de resultado sorteados com as reprovações à parte das aprovações, até metade do conjunto cada, para que um juiz com falhas raras ainda seja medido sobre reprovações suficientes. O conjunto não é a mistura da produção: leia a concordância dele ao lado da parcela de reprovações. A calibração no LoopTrace abaixo compara cada veredito com o resultado e mede a mistura da produção.',
      drawn: (failing: number, passing: number) =>
        `rótulos de resultado sorteados: ${failing} reprovações, ${passing} aprovações`,
      lastRun: 'Última rodada',
      judgedHead: 'Julgado',
      judgedBy: { factory: 'Na fábrica', looptrace: 'Pelo LoopTrace' },
      loopTraceDays: (days: number, of: number) =>
        days >= of
          ? `O LoopTrace respondeu ${of} dias seguidos: esta calibração não conta mais.`
          : `O LoopTrace respondeu ${days} de ${of} dias seguidos: esta calibração ainda precisa passar.`,
      statuses: {
        never: 'Nunca calibrado',
        stale: 'Não calibrado: o juiz mudou desde então',
        insufficient: 'Não calibrado: dados insuficientes',
        above_threshold: 'Não calibrado: falsas aprovações demais',
        calibrated: 'Calibrado',
      } as Record<string, string>,
      rate: (part: number, whole: number, rate: string) => `${rate} (${part} de ${whole})`,
      none: '–',
      run: 'Rodar calibração',
      running: 'Rodando',
      queued: 'Na fila. O cron julga algumas passagens a cada dez minutos.',
      runOf: (name: string) => `Rodar a calibração de ${name}`,
      threshold: (max: string) =>
        `Um juiz que aprova mais de ${max} das passagens que você reprovou não está calibrado.`,
      looptrace: {
        title: 'Calibração no LoopTrace',
        about:
          'Cada veredito também vai para o LoopTrace, que o compara com o que aconteceu com a passagem: liberada conta como trabalho bom; devolvida, revertida, com CI vermelho ou com achado na checagem de release, como ruim. Ninguém rotula nada. Quando o LoopTrace responde, um juiz só abre issue se as duas calibrações passarem; quando ele está fora do ar, a calibração acima decide sozinha.',
        nativeAbout:
          'Para um juiz na API Decisions, o LoopTrace também faz a mesma pergunta por conta própria, nos mesmos papéis e na mesma amostra, e sua calibração aparece na linha abaixo. Quando ela passa, o LoopTrace julga esse avaliador no lugar da fábrica, e suas falhas abrem issue enquanto a calibração da fábrica acima também passar, até o LoopTrace responder 14 dias seguidos.',
        native: (name: string) => `${name} · juiz do próprio LoopTrace`,
        limits: (kappa: string, abstention: string, pairs: number) =>
          `Também precisa de kappa de pelo menos ${kappa}, abstenções abaixo de ${abstention} e pelo menos ${pairs} pares.`,
        scorer: 'Avaliador',
        status: 'Situação',
        agreement: 'Concordância',
        kappaHead: 'Kappa',
        falsePass: 'Taxa de falsas aprovações',
        abstention: 'Abstenções',
        pairs: 'Pares',
        asked: 'Consultado',
        kappa: (value: number, error: number | null) =>
          error === null ? value.toFixed(2) : `${value.toFixed(2)} ± ${error.toFixed(2)}`,
        unreached: (reason: string) => `Sem resposta desde: ${reason}`,
        statuses: {
          never: 'Ainda não consultado',
          unreached: 'LoopTrace fora do ar: a calibração acima decide',
          refused: 'Não calibrado: o avaliador no LoopTrace não é o da fábrica',
          other_judge: 'Não calibrado: o LoopTrace calibrou outro juiz',
          insufficient: 'Não calibrado: pares insuficientes',
          abstains: 'Não calibrado: abstém-se demais',
          above_threshold: 'Não calibrado: falsas aprovações demais',
          low_agreement: 'Não calibrado: concordância baixa demais',
          calibrated: 'Calibrado',
        } satisfies Record<LoopTraceStatus | 'never', string>,
      },
      candidatesTitle: 'Passagens para rotular',
      candidatesAbout:
        'Passagens concluídas dos últimos 30 dias e todas as que você rotulou. As que deram errado vêm primeiro.',
      noCandidates: 'Nenhuma passagem para rotular ainda.',
      signals: {
        sent_back: 'devolvida',
        error: 'terminou com erro',
        review_rounds: 'muitas rodadas de revisão',
        out_of_time: 'ficou sem tempo',
      } satisfies Record<CalibrationSignal, string>,
      passLine: (o: { role: string; repository: string; issue: number; attempt: number }) =>
        `${o.role}, ${o.repository}#${o.issue}, tentativa ${o.attempt}`,
      labelOf: (scorer: string, run: number) => `Seu rótulo da passagem ${run} para ${scorer}`,
      unlabelled: 'Sem rótulo',
      labelledBy: (by: string, when: string) => `rotulada por ${by} ${when}`,
      showEvidence: 'Mostrar o que o juiz lê',
      hideEvidence: 'Ocultar',
      loadingEvidence: 'Lendo',
      issueNote: 'O juiz de aderência à tarefa também lê a issue da tarefa.',
      openIssue: 'Abrir a issue',
    },
    settings: {
      falsePassTitle: 'Limite da calibração',
      falsePassAbout:
        'A maior parte das passagens que você reprovou que um juiz pode aprovar e ainda abrir issues em automático.',
      falsePassLabel: 'Máximo de falsas aprovações, por cento',
      modeTitle: 'Modo',
      scorersTitle: 'Avaliadores',
      scorersAbout:
        'Uma mudança é lida pela próxima rodada do cron, em até dez minutos. Ela nunca muda o que é dito a um juiz.',
      scorer: 'Avaliador',
      enabled: 'Julga',
      enabledOf: (name: string) => `${name} julga`,
      sample: 'Amostra',
      sampleOf: (name: string) => `Amostra de ${name}, percentual das execuções terminadas`,
      model: 'Modelo do juiz',
      modelOf: (name: string) => `Modelo do juiz de ${name}`,
      modelDefault: (model: string) => `padrão: ${model}`,
      computed: 'Calculado do histórico, sem modelo',
      save: 'Salvar',
      saving: 'Salvando',
      saved: 'Salvo',
      backfillTitle: 'Julgar execuções passadas',
      backfillAbout:
        'Julgue as execuções de um período com um avaliador. Nada roda antes de você confirmar, e uma execução que já tem veredito nunca é julgada de novo.',
      from: 'De',
      to: 'Até',
      backfillSample: 'Amostra, em %',
      preview: 'Ver prévia',
      previewing: 'Lendo',
      confirm: 'Confirmar e enfileirar',
      queued: 'Na fila. O cron julga alguns vereditos a cada dez minutos.',
      already: 'Já julgadas',
      adds: 'Este pedido adiciona',
      remaining: 'Ficam sem julgar',
      estimated: 'Custo estimado',
      noEstimate: 'sem veredito para estimar',
      offWarning: 'O modo está desligado, então nada é julgado, nem um pedido, até você mudar.',
      requests: 'Pedidos',
      noRequests: 'Nenhum pedido ainda.',
      running: 'Rodando',
      done: (when: string) => `Concluído ${when}`,
      requestLine: (o: { scorer: string; from: string; to: string; sample: number }) =>
        `${o.scorer}, ${o.from} a ${o.to}, ${o.sample}%`,
    },
    rules: {
      pick: 'Escolha um avaliador à esquerda para ler como ele julga.',
      judges: 'Julga',
      reads: 'Lê',
      readsPass: 'os números da execução e seus passos',
      readsIssue: 'os números da execução, seus passos e a issue da tarefa',
      readsHistory:
        'o histórico da tarefa terminada: rodadas de revisão, devoluções e novas tentativas',
      computed: 'nenhum: calculado do histórico, sem modelo e sem calibração',
      sampleLine: 'Amostra',
      sampleText: (sample: number) => `${sample}% das execuções terminadas`,
      modelLine: 'Juiz',
      labelsTitle: 'Rótulos',
      label: 'Rótulo',
      score: 'Nota',
      counts: 'Conta como',
      pass: 'aprovação',
      fail: 'falha',
      nothing: 'nada: não entra em nenhuma taxa',
      thresholds: 'Quando uma proposta abre',
      thresholdsText: (o: { due: number; min: number; ageDays: number; passing: number }) =>
        `Um rótulo julgado abaixo de ${o.passing} reprova. ${o.due} falhas deste avaliador para um agente abrem uma proposta na hora; ${o.min} abrem quando a mais antiga esperou ${o.ageDays} dias. Enquanto a issue da última proposta estiver aberta, nada novo é proposto.`,
      afterwards: 'O que acontece com uma proposta',
      afterwardsText:
        'Ela é uma issue no repositório da fábrica que lista os vereditos reprovados. A fábrica trabalha nela como em qualquer issue. Uma mudança nas instruções de um agente chega a você como pull request em rascunho, e você roda pnpm evals:check antes do merge.',
      windowText: (o: { settle: number; days: number }) =>
        `Uma execução é julgada quando tem ${o.settle} minutos e nunca depois de ${o.days} dias.`,
    },
  },
  history: {
    heading: 'Histórico',
    search: 'Buscar o que os agentes fizeram',
    placeholder: 'Uma palavra ou frase',
    submit: 'Buscar',
    tooShort: 'Digite ao menos 2 caracteres.',
    repository: 'Repositório',
    anyRepository: 'Qualquer repositório',
    role: 'Papel',
    anyRole: 'Qualquer papel',
    from: 'De',
    to: 'Até',
    off: 'A busca no histórico não está configurada. Peça ao administrador para ativá-la.',
    unavailable: 'O Looptrace não respondeu, então a busca não pôde ser feita.',
    empty: 'Nada encontrado.',
    attempt: (n: number) => `tentativa ${n}`,
    openTask: 'Abrir a tarefa nesta passagem',
    openTrace: 'Abrir no Looptrace',
    input: 'Entrada',
    output: 'Saída',
    previous: 'Anterior',
    next: 'Próxima',
    page: (n: number) => `Página ${n}`,
  },
  inbox: {
    filter: 'Mostrar só',
    everything: 'Tudo',
    openPage: 'Abrir a tarefa em página própria',
    heading: 'Caixa de entrada',
    nothing: 'Nada espera por você.',
    question: 'Responder a uma pergunta',
    review: 'Revisar o pull request',
    handoff: 'Precisa de uma pessoa',
    failed: 'Falhou',
    main_red: 'A branch padrão está vermelha',
    keyRefused: 'A chave de um assistente é recusada',
    keyRefusedDetail: (provider: string) =>
      `${provider} recusa a chave dos assistentes que rodam nele, então eles falham até ela ser trocada.`,
    queueIdle: 'Nenhum worker pega as execuções na fila',
    queueIdleAction: 'Confira se os workers estão rodando. Saúde tem os detalhes.',
    checkFailed: 'falhou',
  },
  code: {
    heading: 'Modo Código',
    sessions: 'Sessões',
    none: 'Nenhuma sessão ainda.',
    newSession: 'Nova sessão',
    back: 'Voltar às sessões',
    enableFirst: 'Habilite um repositório primeiro',
    noAgent: 'Nenhum agente pode iniciar agora.',
    repository: 'Repositório',
    baseBranch: 'Branch base',
    agent: 'Agente',
    mode: 'Modo',
    modes: { ask: 'Perguntar', plan: 'Planejar', code: 'Codar' },
    message: 'Primeira mensagem',
    messagePlaceholder: 'Descreva uma mudança, pergunte sobre o código ou cole um erro',
    hero: 'O que o agente deve fazer?',
    heroAbout:
      'Uma sessão é uma branch própria em um sandbox. Você conversa, o agente trabalha lá e você lê cada mudança ao lado da conversa.',
    editor: {
      resizeSide: 'Redimensionar a barra lateral',
      resizeEditor: 'Redimensionar o agente e o editor',
      tabs: 'Editores abertos',
      close: (name: string) => `Fechar ${name}`,
      diffTab: (name: string) => `${name} (mudanças)`,
      side: 'Barra lateral',
      status: 'Estado da sessão',
      cost: (usd: string) => `Custo até agora: ${usd}`,
      costUnreported: 'Custo não informado por este agente',
    },
    filter: 'Filtrar sessões',
    hideEnded: 'Esconder sessões encerradas',
    noMatch: 'Nenhuma sessão corresponde.',
    start: 'Iniciar',
    retry: 'Enviar a mensagem de novo',
    states: {
      idle: 'Pronta',
      queued: 'Na fila',
      starting: 'Iniciando',
      running: 'Em andamento',
      waiting_input: 'Esperando você',
      stopped: 'Interrompida',
      ended: 'Encerrada',
      failed: 'Falhou',
    },
    missing: 'Esta sessão não existe.',
    changes: {
      panel: 'Painel lateral',
      tabs: 'Abas do painel',
      title: 'Alterações',
      show: 'Mostrar o painel lateral',
      hide: 'Esconder o painel lateral',
      loading: 'Lendo as alterações…',
      empty: 'Nenhuma alteração ainda',
      files: 'Arquivos alterados',
      binary: 'Arquivo binário',
      lines: (added: number, removed: number) => `+${added} −${removed}`,
      open: (path: string) => `Abrir as alterações de ${path}`,
      diffOf: (path: string) => `Alterações de ${path}`,
      unchanged: (n: number) =>
        n === 1 ? 'Mostrar 1 linha sem alteração' : `Mostrar ${n} linhas sem alteração`,
      stored: 'Do fim do último turno.',
      pullRequest: {
        heading: 'Pull request',
        title: 'Título',
        body: 'Descrição',
        open: 'Abrir pull request',
        opening: 'Abrindo…',
        again: 'Enviar as novas alterações',
        sending: 'Enviando…',
        commitTitle: 'Mensagem do commit: dá nome ao novo commit do pull request',
        noChanges: 'Nada a enviar: a sessão não tem alterações.',
        noTitle: 'Digite um título para abrir o pull request.',
        noCommitTitle: 'Digite uma mensagem de commit para enviar as alterações.',
        sent: (n: number) => `As alterações foram enviadas ao pull request #${n}.`,
        draftNote: 'Abre como rascunho, na branch de integração. Nada a integra a partir daqui.',
        link: (n: number) => `Pull request #${n}`,
        failed: (why: string) => `O pull request não foi aberto: ${why}`,
      },
    },
    files: {
      tab: 'Arquivos',
      filter: 'Filtrar arquivos',
      tree: 'Arquivos do workspace',
      loading: 'Lendo os arquivos…',
      empty: 'Nenhum arquivo no workspace',
      noMatch: 'Nenhum arquivo corresponde',
      viewerOf: (path: string) => `Conteúdo de ${path}`,
      truncated: (n: number) => `Mostrando os primeiros ${n} bytes: o arquivo é maior.`,
      mentions: 'Arquivos para mencionar',
      openFile: (path: string) => `Abrir ${path}`,
      ended: 'A sessão terminou, então o workspace e os arquivos dela não existem mais.',
      unavailable:
        'O workspace não está rodando, então os arquivos dele não podem ser lidos agora.',
    },
    conversation: {
      label: 'Conversa',
      assistContext: (
        repository: string,
        branch: string,
        changed: string[] | undefined,
        more: number,
      ) =>
        `Uma mensagem do dono para o agente de código de uma sessão em ${repository}, branch de trabalho ${branch}. ${
          changed === undefined
            ? 'Não foi possível ler os arquivos que a sessão alterou.'
            : changed.length === 0
              ? 'A sessão ainda não alterou nenhum arquivo.'
              : `Arquivos que a sessão alterou: ${changed.join(', ')}${more > 0 ? ` e mais ${more}` : ''}.`
        }`,
      empty: 'Nada foi dito ou feito ainda.',
      loading: 'Carregando a sessão…',
      you: 'Você',
      agent: 'Agente',
      ranCommands: (n: number) => (n === 1 ? 'Executou 1 comando' : `Executou ${n} comandos`),
      edited: 'Editou',
      lines: (added: number, removed: number) => `+${added} −${removed}`,
      tool: 'Ferramenta',
      error: 'Erro',
      failed: 'Falhou',
      noOutput: 'Sem saída.',
      running: 'Ainda sem resultado.',
      modeLabel: 'Modo',
      modeAbout: {
        ask: 'Responde perguntas sobre o código. Não altera nada.',
        plan: 'Lê o código e escreve um plano. Não altera nada.',
        code: 'Lê, edita arquivos e roda comandos no checkout.',
      },
      send: 'Enviar',
      sending: 'Enviando…',
      stop: 'Parar',
      message: 'Mensagem para o agente',
      placeholder: 'Responda, peça uma mudança ou digite @ para citar um arquivo',
      by: 'Agente desta sessão',
      plan: {
        title: 'O agente propôs um plano',
        accept: 'Aceitar',
        revise: 'Revisar',
        reject: 'Rejeitar',
        answered: { accept: 'Aceito', revise: 'Revisado', reject: 'Rejeitado' },
        reviseLabel: 'O que deve mudar no plano?',
        assistContext: (plan: string, cut: boolean) =>
          `O dono está revisando o plano abaixo, que o agente de código propôs e ainda não executou: o que ele escreve é uma mudança neste plano, não nos arquivos que a sessão já alterou. O plano${cut ? ' (cortado: só o começo aparece)' : ''}:\n${plan}\n`,
        sendRevision: 'Enviar revisão',
        cancel: 'Cancelar',
        sending: 'Enviando…',
      },
      waitingWorkspace:
        'Esperando um espaço de trabalho: todos estão em uso. Encerrar outra sessão, ou deixá-la ociosa até o espaço dela fechar, libera um.',
      missingBranch: (branch: string, repository: string) =>
        `A branch ${branch} não existe em ${repository}. Inicie uma sessão numa branch que o repositório tem.`,
      stateLine: {
        idle: 'Pronta para a próxima mensagem.',
        queued: 'Na fila: o agente começa logo.',
        starting: 'Iniciando o agente…',
        running: 'O agente está trabalhando…',
        waiting_input: 'Esperando por você.',
        stopped:
          'Parada para liberar o espaço de trabalho. A próxima mensagem o restaura e inicia o agente de novo.',
        ended: 'A sessão terminou.',
        failed: 'O último turno falhou. Uma mensagem tenta de novo.',
      },
      commands: {
        about: {
          ask: 'Responder perguntas sobre o código; não muda nada.',
          plan: 'Ler o código e escrever um plano.',
          code: 'Editar arquivos e rodar comandos.',
          model: 'Escolher o modelo do agente.',
          rename: 'Renomear a sessão.',
          diff: 'Mostrar ou esconder as mudanças.',
          files: 'Mostrar ou esconder os arquivos.',
          stop: 'Parar o turno em andamento.',
          end: 'Encerrar a sessão.',
        },
        reasons: {
          sameMode: 'A sessão já está neste modo.',
          ended: 'A sessão terminou.',
          notRunning: 'Nenhum turno em andamento.',
        },
        withArguments: (name: string) =>
          `/${name} não aceita nada depois: envie /${name} sozinho e use o que ele abre.`,
        list: 'Comandos',
        model: 'Modelo',
        modelDefault: 'O padrão do agente',
        noModels: 'Este agente não lista modelos: só o padrão dele pode ser usado.',
        rename: 'Título',
        inputLabel: { model: 'Modelo do agente', rename: 'Novo título da sessão' },
        save: 'Salvar',
        cancel: 'Cancelar',
      },
      confirmEnd:
        'Encerrar a sessão? O sandbox e o workspace são liberados de vez: as mudanças não enviadas em um pull request se perdem.',
      refused: {
        queued: 'Já há uma mensagem esperando o agente. Espere ela começar.',
        starting: 'O agente está iniciando. Espere o fim do turno.',
        waiting_input: 'O agente espera uma resposta ao plano. Responda primeiro.',
        ended: 'A sessão terminou.',
      },
    },
  },

  plans: {
    heading: 'Planos',
    enableFirst: 'Ative um repositório primeiro',
    enableFirstText:
      'Um plano é escrito para um repositório, e a fábrica só trabalha nos que você ativa.',
    openRepositories: 'Abrir Repositórios',
    newPlan: 'Novo plano',
    whatBuilt: 'O que você quer construir?',
    repository: 'Repositório',
    goal: 'Objetivo',
    goalPlaceholder:
      'Descreva o resultado, por exemplo: acrescentar uma linha de comando com uma tela de ajuda e uma opção de versão.',
    make: 'Fazer um plano',
    earlier: 'Planos anteriores',
    none: 'Nenhum plano ainda.',
    status: {
      planning: 'Planejando',
      ready: 'Pronto para revisar',
      failed: 'Falhou',
      created: 'Issues criadas',
    },
    back: '← Planos',
    loading: 'Carregando…',
    reading: 'Um agente está lendo o repositório',
    readingText: 'Isso leva um ou dois minutos. A página se atualiza sozinha.',
    failedTitle: 'O plano não saiu',
    noReason: 'Nenhum motivo foi registrado.',
    tryAgain: 'Tentar de novo',
    issues: 'Issues',
    include: (n: number) => `Incluir a issue ${n}`,
    titleOf: (n: number) => `Título da issue ${n}`,
    moveUp: (n: number) => `Subir a issue ${n}`,
    moveDown: (n: number) => `Descer a issue ${n}`,
    removeLabel: (n: number) => `Tirar a issue ${n}`,
    remove: 'Tirar',
    descriptionOf: (n: number) => `Descrição da issue ${n}`,
    issueLink: (n: number) => `Issue #${n}`,
    started: 'Iniciada',
    startThis: 'Iniciar esta',
    startedIssue: (n: number) => `Issue #${n} iniciada.`,
    saveChanges: 'Salvar alterações',
    saved: 'Salvo.',
    createIssues: 'Criar as issues',
    createAndStart: 'Criar as issues e iniciar',
    toCreate: (n: number) => `${n} ${n === 1 ? 'issue' : 'issues'} para criar`,
    refused: (n: number, failure: string) => `Criei ${n}, e então o GitHub recusou: ${failure}`,
    created: (n: number, start: boolean) =>
      `${n} ${n === 1 ? 'issue criada' : 'issues criadas'}${start ? ' e iniciadas' : ''}.`,
  },
  trust: {
    heading: 'Confiança',
    intro:
      'O que a camada de confiança encontrou nas conversas da fábrica: os chats com o assistente, as mensagens a um agente parado e cada passada de agente. Ela registra cada violação de política, inclusive o que a proteção em linha não bloqueou, e não devolve nenhum texto de conversa.',
    unknown: 'desconhecido',
    unknownWhy: (reason: string) => `A camada de confiança não respondeu: ${reason}`,
    off: 'A camada de confiança está desligada, então nenhuma conversa é verificada.',
    offHow: 'Para ligar, defina estas variáveis no servidor da fábrica e reinicie:',
    violations: 'Violações de política',
    noViolations: 'Nenhuma violação de política registrada.',
    blocked: 'bloqueada pela proteção',
    notBlocked: 'passou',
    noTask: 'sem tarefa',
    themes: 'Temas',
    noThemes: 'Nenhum tema ainda.',
    conversations: (n: number) => `${n} ${n === 1 ? 'conversa' : 'conversas'}`,
    trends: 'Tendências',
    noTrends: 'Nenhuma tendência ainda.',
    sentiment: (value: string) => `sentimento ${value}`,
    violationsIn: (n: number) => `${n} ${n === 1 ? 'violação' : 'violações'}`,
  },
}
