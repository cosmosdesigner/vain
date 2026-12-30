import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createRegistry, selectAgentModel } from './agents.js';
import type { AgentDefinition, AgentExecution, AgentModelCandidate, AgentModelRequest, AgentResolveRequest } from './agents.js';
import { createEngine } from './engine.js';
import type { EngineEvent, EngineModel, EngineOptions, EngineResources, EngineTool, EngineValue } from './engine.js';
import { createMemoryOrchestrationJournal } from './orchestration-journal.js';
import type { JournalEntry } from './orchestration-journal.js';
import { orchestrationIdentifier, validatePlanningDecision } from './orchestration-plan.js';
import type { OrchestrationTask, PlanningDecision } from './orchestration-plan.js';
import { asText, budgetReason, contextEstimate, intersection, modelTool, OrchestrationStop, publicSnapshot, safeScope, scopeDigest, validLimits } from './orchestration-scope.js';
import { createInferenceLane, readWavePrefix, runReadWave } from './orchestration-scheduler.js';
import type {
  Operation, OrchestrationEvent, OrchestrationResumeInput, OrchestrationRun,
  OrchestrationScope, OrchestrationSnapshot, Orchestrator, OrchestratorOptions,
} from './orchestration-types.js';

export type * from './orchestration-types.js';
export type * from './orchestration-plan.js';
export { validatePlanningDecision } from './orchestration-plan.js';
export { createFileOrchestrationJournal, createMemoryOrchestrationJournal, JournalConflictError } from './orchestration-journal.js';
export type * from './orchestration-journal.js';

const PLAN_ATTEMPTS = 3;
const PLAN_PROTOCOL = `Return just one JSON object. Use {"kind":"clarify","question":"..."} only if a decision is essential.
Otherwise use {"kind":"direct"|"delegate","tasks":[{"id":"...","objective":"...","dependsOn":[],"capabilities":[],"toolNames":[],"resourceIds":[],"acceptance":["..."]}]}.
One task for direct. Use only provided tool/resource IDs. Tasks receive only their own scope and verified evidence from direct dependencies.
On replan preserve completed tasks verbatim. Each acceptance criterion must be independently checkable.`;
const PROPOSAL_PROTOCOL = `Return just a JSON object with instructions (string), capabilities (string array), tools (string array),
model (object, use {} to inherit routing), budget (object with modelRounds, toolCalls and timeoutMs).
Do not include an ID or version, request additional authority, or exceed the supplied budget.`;
const terminal = new Set(['completed', 'partial', 'failed']);

export function createOrchestrator(options: OrchestratorOptions): Orchestrator {
  const { consumerId } = options;
  if (!orchestrationIdentifier(consumerId)) throw new Error('Invalid orchestration consumer ID');
  if (options.registry && options.registry.consumerId !== consumerId) throw new Error('Agent registry belongs to a different consumer');
  const readConcurrency = options.maxConcurrentReadTasks ?? 1;
  if (!Number.isSafeInteger(readConcurrency) || readConcurrency < 1 || readConcurrency > 16) {
    throw new Error('Invalid maxConcurrentReadTasks: expected 1–16');
  }
  const initialLimits = validLimits(options.limits);
  const journal = options.journal ?? createMemoryOrchestrationJournal<OrchestrationSnapshot>();
  const registry = options.registry ?? createRegistry({ consumerId });
  const active = new Map<string, AbortController>();
  const scheduleInference = createInferenceLane();
  // Keep the host exclusive per run; only eligible turns within that run can overlap.
  let busy = false;
  let closed = false;
  const identity = (runId: string) => {
    if (!orchestrationIdentifier(runId)) throw new Error('Invalid orchestration run ID');
    return { consumerId, runId };
  };
  async function read(runId: string) {
    const entry = await journal.read(identity(runId));
    if (entry && (entry.value.version !== 1 || entry.value.consumerId !== consumerId || entry.value.runId !== runId)) {
      throw new Error('Invalid orchestration journal identity');
    }
    return entry;
  }

  function launch(runId: string, input: OrchestrationScope, start: () => Promise<JournalEntry<OrchestrationSnapshot>>,
    resume?: OrchestrationResumeInput): OrchestrationRun {
    identity(runId);
    if (closed || busy) throw new Error(closed ? 'Orchestrator is closed' : 'Another orchestration is active');
    const scope = safeScope(input);
    const controller = new AbortController();
    busy = true;
    active.set(runId, controller);
    const callerSignal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
    const result = execute().finally(() => { active.delete(runId); busy = false; });
    return { runId, result, cancel: () => controller.abort() };

    async function execute() {
      let entry = await start();
      const state = () => entry.value;
      if (terminal.has(state().status) || state().unknownEffect) return publicSnapshot(state());
      if (state().worker && !resume?.recoverInterrupted) throw new Error('Run has an active or interrupted worker');
      if (state().clarification && resume?.clarification === undefined) return publicSnapshot(state());
      const clarification = resume?.clarification === undefined ? undefined : asText(resume.clarification, 'clarification', 8000);
      if (clarification !== undefined && !state().clarification) throw new Error('Run is not waiting for clarification');
      const approval = resume?.approval;
      const pending = state().approval;
      if (approval && (!pending || approval.id !== pending.id || !['allow', 'deny'].includes(approval.decision) ||
        (approval.persistAgent && (pending.kind !== 'agent' || approval.decision !== 'allow')))) {
        throw new Error('Approval does not match the pending orchestration request');
      }
      if (approval && state().approvalDecisions.some(item => item.approval.id === approval.id)) {
        throw new Error('Approval was already decided');
      }
      const priorDecision = () => state().approvalDecisions.find(item => item.approval.id === state().approval?.id);
      if (pending && !approval && !priorDecision() && !callerSignal.aborted && !resume?.recoverInterrupted) return publicSnapshot(state());

      const limits = intersection(state().limits, initialLimits);
      const deadline = state().createdAt + limits.timeoutMs;
      const work = new AbortController();
      const signal = AbortSignal.any([callerSignal, work.signal]);
      const timer = setTimeout(() => work.abort(), Math.max(0, deadline - Date.now()));
      const sessionId = `${consumerId}/${runId}`;
      const owner = randomUUID();
      let updates = Promise.resolve();
      const denials = new Map<string, { kind: Operation; agent: boolean }>();
      type Event = Omit<OrchestrationEvent, 'sequence' | 'at'>;
      function update(change: (next: OrchestrationSnapshot) => void, ...events: Event[]) {
        const job = updates.then(async () => {
          const next = structuredClone(state());
          change(next);
          const items = events.map((event, index) => ({ ...event, sequence: next.events.length + index + 1, at: Date.now() }));
          next.events.push(...items);
          entry = await journal.commit(identity(runId), entry.revision, next);
          for (const item of items) {
            try { input.onEvent?.(structuredClone(item)); } catch { /* Observers cannot change execution. */ }
          }
        });
        updates = job;
        return job;
      }
      function check() {
        if (callerSignal.aborted) throw new OrchestrationStop('cancelled', 'Cancelled by caller');
        if (signal.aborted || Date.now() >= deadline) throw new OrchestrationStop('partial', 'Execution deadline exhausted');
      }
      async function interruptible<T>(invoke: () => T | Promise<T>): Promise<T> {
        check();
        const interruption = Promise.withResolvers<never>();
        const abort = () => interruption.reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        try {
          const value = await Promise.race([interruption.promise, Promise.resolve().then(() => {
            check();
            return invoke();
          })]);
          check();
          return value;
        } catch (error) {
          check();
          throw error;
        } finally {
          signal.removeEventListener('abort', abort);
        }
      }
      async function reserve(kind: Operation, operationSignal = signal, taskId?: string) {
        if (signal.aborted || operationSignal.aborted || Date.now() >= deadline) return false;
        let allowed = false;
        let agentLimit = false;
        await update(next => {
          if (!signal.aborted && !operationSignal.aborted && Date.now() < deadline && next.used[kind] < limits[kind]) {
            const task = taskId === undefined ? undefined : next.tasks[taskId];
            if (task?.agent && kind !== 'verification') {
              const counters = task.agentUsed ??= { model: 0, tool: 0 };
              const maximum = task.agent.definition.budget[kind === 'model' ? 'modelRounds' : 'toolCalls'];
              if (counters[kind] >= maximum) { agentLimit = true; return; }
              counters[kind]++;
            }
            next.used[kind]++;
            allowed = true;
          }
        });
        if (taskId !== undefined && (agentLimit ||
          (!allowed && !signal.aborted && !operationSignal.aborted && Date.now() < deadline))) {
          denials.set(taskId, { kind, agent: agentLimit });
        }
        return allowed && !signal.aborted && !operationSignal.aborted && Date.now() < deadline;
      }
      const constraints = () => ({ maxTasks: limits.maxTasks, toolNames: [...scope.tools.keys()], resourceIds: Object.keys(scope.resources) });
      function routeRequest(context: unknown, capabilities: readonly string[] = []): AgentModelRequest {
        return { ...options.routing, capabilities, contextTokens: contextEstimate(context, options.contextTokens) };
      }
      function checkRoute(candidate: AgentModelCandidate, context: unknown, capabilities: readonly string[] = [], requirements?: AgentDefinition['model']) {
        const request = routeRequest(context, capabilities);
        const selected = selectAgentModel({
          ...request, requirements, pin: request.pin ?? candidate.id, lockedDestination: candidate,
          candidates: request.candidates.filter(current => current.id === candidate.id &&
            current.model === candidate.model && current.remote === candidate.remote),
        });
        if (selected.status === 'blocked') throw new OrchestrationStop('blocked', selected.reason);
      }
      function boundModel(candidate: AgentModelCandidate, capabilities: readonly string[] = [], requirements?: AgentDefinition['model']): EngineModel {
        return request => scheduleInference(request.signal, async () => {
          check();
          request.signal.throwIfAborted();
          const { signal: _signal, ...context } = request;
          checkRoute(candidate, context, capabilities, requirements);
          const output = await options.modelFor(structuredClone(candidate))(request);
          request.signal.throwIfAborted();
          check();
          return output;
        });
      }
      async function settled(status: OrchestrationSnapshot['status'], reason: string, details?: {
        final?: { id: string; evidence: EngineValue }; clarification?: string;
      }) {
        await update(next => {
          next.status = status;
          next.reason = reason;
          delete next.worker;
          if (status !== 'blocked' && status !== 'cancelled') delete next.approval;
          if (details?.final) {
            next.finalEvidence = details.final.evidence;
            next.finalVerificationId = details.final.id;
          }
          if (details?.clarification) {
            next.clarification = details.clarification;
            delete next.structuredPending;
          }
        }, { type: 'status', status, reason });
        return publicSnapshot(state());
      }
      async function structured(stage: string, protocol: string, prompt: EngineValue): Promise<unknown> {
        check();
        const objective = `${protocol}\n\n${JSON.stringify(prompt)}`;
        const request = { objective, resources: {}, tools: [], messages: [{ role: 'user' as const, text: objective }],
          sessionId, turnId: randomUUID(), signal };
        const context = { objective, messages: request.messages };
        const prior = state().structuredPending;
        if (prior && prior.stage !== stage) throw new Error('Pending structured stage does not match');
        const selection = prior ? { status: 'selected' as const, candidate: prior.candidate, reason: 'Previously selected route' }
          : selectAgentModel(routeRequest(context));
        if (selection.status === 'blocked') throw new OrchestrationStop('blocked', selection.reason);
        checkRoute(selection.candidate, context);
        if (!await reserve('model')) { check(); throw new OrchestrationStop('partial', budgetReason('model')); }
        await update(next => { next.structuredPending = { stage, candidate: selection.candidate }; },
          { type: 'route', turnId: request.turnId, reason: `${selection.candidate.id}: ${selection.reason}` });
        // Stop waiting on abort, but leave the actual provider promise in the serial inference lane.
        const response = await interruptible(() => boundModel(selection.candidate)(request));
        const usage = response.usage;
        if (usage && [usage.input, usage.output].every(value => Number.isSafeInteger(value) && value >= 0)) {
          await update(next => { next.structuredUsage.push({ turnId: request.turnId, input: usage.input, output: usage.output }); });
        }
        if (!response.text || response.text.length > 65_536 || response.calls?.length) throw new Error('Invalid structured model response');
        return JSON.parse(response.text) as unknown;
      }

      function completedTasks() {
        return state().plan?.tasks.filter(task => state().tasks[task.id]?.status === 'completed') ?? [];
      }
      function taskResult(task: OrchestrationTask) {
        const entry = state().tasks[task.id];
        return { taskId: task.id, answer: entry.attempts.at(-1)?.result?.answer ?? '', evidence: entry.evidence?.value ?? null };
      }
      async function plan() {
        check();
        const oldCompleted = completedTasks();
        const available = constraints();
        const prompt = {
          objective: state().objective, acceptance: state().acceptance, clarifications: state().clarifications,
          tools: available.toolNames, resources: available.resourceIds, maxTasks: available.maxTasks,
          completed: oldCompleted.map(task => ({ ...task })),
          feedback: state().pendingReplan ? 'A task or the consolidated result did not meet independent verification.' : null,
          failures: state().plan?.tasks.flatMap(task => {
            const reason = state().tasks[task.id]?.reason;
            return reason ? [{ id: task.id, reason }] : [];
          }) ?? [],
        };
        let decision: PlanningDecision | undefined;
        if (state().mode === 'direct') {
          try {
            decision = validatePlanningDecision({
              kind: 'direct', tasks: [{ id: 'direct', objective: state().objective, dependsOn: [], capabilities: [],
                toolNames: available.toolNames, resourceIds: available.resourceIds, acceptance: state().acceptance }],
            }, available);
          } catch (error) {
            throw new OrchestrationStop('failed', error instanceof Error ? error.message : 'Invalid plan');
          }
        } else {
          let lastError: string | undefined;
          for (let attempt = 0; attempt < PLAN_ATTEMPTS; attempt++) {
            const protocol = lastError === undefined ? PLAN_PROTOCOL
              : `${PLAN_PROTOCOL}\nYour previous reply was rejected: ${lastError}. Return ONLY one valid JSON object with no code fences or commentary and exactly the specified keys.`;
            let raw: unknown;
            try {
              raw = await structured('plan', protocol, prompt);
            } catch (error) {
              if (error instanceof OrchestrationStop || attempt + 1 >= PLAN_ATTEMPTS) throw error;
              if (error instanceof SyntaxError || (error instanceof Error && error.message === 'Invalid structured model response')) {
                lastError = error instanceof Error ? error.message : 'Invalid model response';
                continue;
              }
              throw error;
            }
            try {
              decision = validatePlanningDecision(raw, available);
              break;
            } catch (error) {
              const message = error instanceof Error ? error.message : 'Invalid plan';
              if (attempt + 1 >= PLAN_ATTEMPTS) throw new OrchestrationStop('failed', message);
              lastError = message;
            }
          }
        }
        if (!decision) throw new OrchestrationStop('failed', 'Invalid plan');
        if (decision.kind === 'clarify') {
          return settled('clarification', 'User decision required', { clarification: decision.question });
        }
        if (oldCompleted.some(task => !isDeepStrictEqual(task, decision.tasks.find(candidate => candidate.id === task.id)))) {
          throw new Error('Replan cannot remove or change completed tasks');
        }
        if (decision.kind === 'direct' && oldCompleted.length && state().plan?.kind === 'delegate') {
          throw new Error('Replan cannot bypass delegated result verification');
        }
        await update(next => {
          if (next.plan) next.superseded.push({ plan: next.plan, tasks: next.tasks });
          const replacement: OrchestrationSnapshot['tasks'] = Object.create(null);
          for (const task of decision.tasks) {
            const prior = oldCompleted.some(done => done.id === task.id) && next.tasks[task.id];
            replacement[task.id] = prior || { status: 'pending', attempts: [] };
          }
          next.plan = decision;
          next.tasks = replacement;
          next.pendingReplan = false;
          next.status = 'running';
          delete next.structuredPending;
        }, { type: 'plan', status: 'running' });
        return undefined;
      }

      async function agent(task: OrchestrationTask, context: (instructions?: string) => unknown, registeredOnly = false) {
        const existing = state().tasks[task.id].agent;
        if (existing) return existing;
        if (state().allocatedAgents >= limits.maxAgents) {
          if (registeredOnly) return undefined;
          throw new OrchestrationStop('partial', 'Global agent budget exhausted');
        }
        const factoryMode = registeredOnly ? 'disabled' : options.factoryMode ?? 'approval-required';
        const policy: AgentResolveRequest['policy'] = {
          tools: task.toolNames, factoryMode, maxAgents: limits.maxAgents,
          budget: { modelRounds: limits.model - state().used.model,
            toolCalls: limits.tool - state().used.tool, timeoutMs: limits.timeoutMs },
        };
        if (policy.budget.modelRounds <= 0) {
          if (registeredOnly) return undefined;
          throw new OrchestrationStop('partial', budgetReason('model'));
        }
        const pending = state().approval;
        const decision = priorDecision();
        if (pending?.kind === 'agent' && decision?.decision === 'deny') {
          await update(next => { delete next.approval; });
          throw new OrchestrationStop('failed', 'Agent creation was denied');
        }
        const approveCreation: AgentResolveRequest['approveCreation'] = pending?.kind === 'agent' && decision?.decision === 'allow'
          ? definition => ({
            approve: isDeepStrictEqual(pending.definition, definition),
            persist: decision.persist === true,
          })
          : undefined;
        // Previously pending creation cannot silently become automatic after a policy change.
        if (pending?.kind === 'agent' && factoryMode === 'automatic') policy.factoryMode = 'approval-required';
        const request: AgentResolveRequest = {
          runId: sessionId, policy, model: routeRequest(context(), task.capabilities), capabilities: task.capabilities,
          contextTokensForDefinition: definition => contextEstimate(context(definition.instructions), options.contextTokens),
          proposal: state().tasks[task.id].proposal, proposalKey: task.id, approveCreation,
        };
        let resolution = await registry.resolve(request);
        if (resolution.status === 'blocked' && request.proposal === undefined &&
          resolution.reason === 'No eligible registered agent; a structured proposal is required') {
          const proposal = await structured(`agent:${task.id}`, PROPOSAL_PROTOCOL, {
            objective: task.objective, capabilities: task.capabilities, tools: task.toolNames,
            budget: { ...policy.budget, modelRounds: policy.budget.modelRounds - 1 },
          });
          if (proposal === null || typeof proposal !== 'object' || Array.isArray(proposal)) throw new Error('Invalid agent proposal');
          await update(next => { next.tasks[task.id].proposal = proposal; delete next.structuredPending; });
          policy.budget.modelRounds = limits.model - state().used.model;
          if (policy.budget.modelRounds <= 0) throw new OrchestrationStop('partial', budgetReason('model'));
          resolution = await registry.resolve({ ...request, proposal });
        }
        check();
        if (resolution.status === 'blocked') {
          if (registeredOnly) return undefined;
          throw new OrchestrationStop('blocked', resolution.reason);
        }
        if (resolution.status === 'approval-required') {
          await update(next => {
            if (next.approval?.kind !== 'agent') {
              next.approval = { kind: 'agent', id: randomUUID(), taskId: task.id, definition: resolution.definition };
            }
            next.tasks[task.id].status = 'blocked';
          }, { type: 'approval', taskId: task.id });
          throw new OrchestrationStop('blocked', 'Agent creation requires approval');
        }
        const execution = registry.startExecution(resolution.instance);
        await update(next => {
          next.tasks[task.id].agent = execution;
          next.tasks[task.id].agentSource = resolution.source;
          delete next.structuredPending;
          next.allocatedAgents++;
          delete next.approval;
        }, { type: 'task', taskId: task.id, reason: `Agent ${resolution.source}: ${execution.definition.id}@${execution.definition.version}` });
        return execution;
      }

      function taskScope(task: OrchestrationTask) {
        const evidence = task.dependsOn.map(id => {
          const verified = state().tasks[id].evidence;
          if (!verified) throw new Error('Dependency lacks independently verified evidence');
          return { ...verified };
        });
        const resources: EngineResources = Object.fromEntries([
          ...task.resourceIds.map(id => [id, scope.resources[id]] as const),
          ...(evidence.length ? [['dependencyEvidence', evidence] as const] : []),
        ]);
        const tools = task.toolNames.map(name => scope.tools.get(name)!);
        const taskPrompt = { objective: task.objective, acceptance: task.acceptance };
        const context = (available: readonly EngineTool[], instructions?: string) =>
          ({ taskPrompt, resources, tools: available.map(modelTool), instructions: instructions ?? '' });
        return { resources, tools, taskPrompt, context };
      }

      type TrackRead = <T>(invoke: () => T | Promise<T>) => Promise<T>;
      async function runTask(task: OrchestrationTask, wave?: { execution: AgentExecution; track: TrackRead }) {
        check();
        const before = state().tasks[task.id];
        if (before.status === 'failed') return false;
        const previous = before.attempts.at(-1);
        const continuing = previous && (previous.result === undefined || previous.result.resumable);
        if (before.status === 'blocked' && previous && !continuing) {
          throw new OrchestrationStop('blocked', before.reason ?? 'Task cannot be resumed safely');
        }
        const { resources, tools, taskPrompt, context } = taskScope(task);
        const execution = wave?.execution ?? (state().plan?.kind === 'delegate'
          ? await agent(task, instructions => context(tools, instructions)) : undefined);
        const definition = execution?.definition;
        if (!continuing && definition && (before.agentUsed?.model ?? 0) >= definition.budget.modelRounds) {
          return false;
        }
        const allowed = definition ? tools.filter(tool => definition.tools.includes(tool.name)) : tools;
        const digest = scopeDigest(allowed, resources);
        // The task objective, acceptance criteria and agent instructions are not inherited from other turns.
        const objective = JSON.stringify({ ...taskPrompt, ...(definition ? { instructions: definition.instructions } : {}),
          ...(previous?.result?.verification?.ok === false && !continuing ? { correction: previous.result.verification.reason ?? 'Previous verification failed' } : {}) });
        const locked = previous?.route ?? execution?.selection.candidate;
        const modelContext = context(allowed, definition?.instructions);
        const route = locked
          ? { status: 'selected' as const, candidate: locked, reason: previous?.routeReason ?? execution!.selection.reason }
          : selectAgentModel(routeRequest(modelContext, task.capabilities));
        if (route.status === 'blocked') throw new OrchestrationStop('blocked', route.reason);
        checkRoute(route.candidate, modelContext, task.capabilities, definition?.model);
        if (continuing && previous.scopeDigest !== digest) throw new OrchestrationStop('blocked', 'Current task scope differs from the interrupted turn');

        if (continuing && previous.result?.approval && !priorDecision()) {
          throw new OrchestrationStop('blocked', 'Tool effect requires approval');
        }
        if (!continuing) {
          if (state().used.model >= limits.model) throw new OrchestrationStop('partial', budgetReason('model'));
          if (state().used.verification >= limits.verification) throw new OrchestrationStop('partial', budgetReason('verification'));
        }
        const budget = previous && continuing ? previous.budget : {
          modelRounds: Math.min(definition?.budget.modelRounds ?? limits.model, limits.model - (wave ? 0 : state().used.model)),
          toolCalls: Math.min(definition?.budget.toolCalls ?? limits.tool, limits.tool - (wave ? 0 : state().used.tool)),
          timeoutMs: Math.max(1, Math.min(definition?.budget.timeoutMs ?? limits.timeoutMs, deadline - Date.now())),
        };
        const turnId = continuing ? previous.turnId : randomUUID();
        await update(next => {
          next.activeTaskIds = [...new Set([...(next.activeTaskIds ?? (next.activeTaskId ? [next.activeTaskId] : [])), task.id])];
          next.activeTaskId = next.activeTaskIds[0];
          next.tasks[task.id].status = 'running';
          if (!continuing) next.tasks[task.id].attempts.push({ turnId, route: route.candidate,
            scopeDigest: digest, routeReason: route.reason, budget });
        }, { type: 'route', taskId: task.id, turnId, reason: `${route.candidate.id}: ${route.reason}` });
        const engineOptions: EngineOptions = {
          model: boundModel(route.candidate, task.capabilities, definition?.model),
          tools: wave ? allowed.map(tool => ({
            ...tool,
            execute: (args, context) => wave.track(() => {
              context.signal.throwIfAborted();
              return tool.execute(args, context);
            }),
          })) : allowed,
          // A wave has no approval path. Fail closed even if an engine proposes an unexpected operation.
          policy: wave ? request => request.effect === 'read' && !request.permissions.length ? 'allow' : 'deny' : options.toolPolicy,
          budget,
          // A verifier is an independent, trusted read-only callback; model assertions alone are never evidence.
          verify: async request => {
            check();
            const verify = () => {
              request.signal.throwIfAborted();
              return options.verify({ ...request, task: structuredClone(task) });
            };
            const verification = await (wave ? wave.track(verify) : verify());
            check();
            return verification.ok && verification.evidence === undefined
              ? { ok: false, reason: 'Verifier did not provide evidence' } : verification;
          },
          hooks: { reserve: request => reserve(request.kind, request.signal, task.id) },
          journal: {
            async appendEvents(session, turn, events) {
              if (session !== sessionId || turn !== turnId) throw new Error('Unexpected turn journal identity');
              await update(next => { (next.turns[turn] ??= []).push(...structuredClone(events)); },
                ...events.map(event => ({ type: 'turn' as const, taskId: task.id, turnId, engineType: event.type })));
            },
            async readSession(session, turn): Promise<readonly EngineEvent[] | null> {
              if (session !== sessionId || turn !== turnId) return null;
              return structuredClone(state().turns[turn] ?? null);
            },
          },
        };
        const engine = state().mode === 'direct' && options.createDirectExecutor
          ? options.createDirectExecutor(engineOptions) : createEngine(engineOptions);
        const prior = priorDecision();
        const toolApproval = prior?.approval.kind === 'tool' ? { id: prior.approval.request.id, decision: prior.decision } : undefined;
        const turnEvents = state().turns[turnId];
        const turn = continuing && (turnEvents?.length || previous.result)
          ? engine.resume({ sessionId, turnId, signal, approval: toolApproval })
          : engine.run({ sessionId, turnId, signal, objective, resources });
        const outcome = await turn.result;
        if (outcome.sessionId !== sessionId || outcome.turnId !== turnId) throw new Error('Unexpected task turn identity');
        if (wave && outcome.approval) throw new Error('Read wave unexpectedly requested approval');
        const verified = outcome.verification;
        const completed = outcome.status === 'completed' && verified?.ok === true && verified.evidence !== undefined &&
          !outcome.approval && !outcome.unknownEffect;
        await update(next => {
          const record = next.tasks[task.id];
          record.attempts.at(-1)!.result = outcome;
          if (next.approval?.taskId === task.id) delete next.approval;
          if (outcome.approval) next.approval = { kind: 'tool', id: randomUUID(), taskId: task.id, request: outcome.approval };
          if (outcome.unknownEffect) next.unknownEffect = outcome.unknownEffect;
          record.reason = outcome.reason;
          record.status = completed ? 'completed' : outcome.resumable ||
            (outcome.status === 'blocked' && verified?.ok !== false) ? 'blocked' : 'failed';
          if (completed) record.evidence = { taskId: task.id, turnId, value: verified.evidence! };
          next.activeTaskIds = next.activeTaskIds?.filter(id => id !== task.id);
          if (next.activeTaskIds?.length) next.activeTaskId = next.activeTaskIds[0];
          else { delete next.activeTaskId; delete next.activeTaskIds; }
        }, { type: outcome.approval ? 'approval' : 'task', taskId: task.id, turnId, reason: outcome.reason });
        if (outcome.unknownEffect) throw new OrchestrationStop('blocked', 'Unknown effect; reconcile externally. The operation will not be replayed.');
        check();
        const denial = denials.get(task.id);
        denials.delete(task.id);
        if (denial) throw new OrchestrationStop('partial', denial.agent ? `Agent ${denial.kind} budget exhausted` : budgetReason(denial.kind));
        if (outcome.status === 'blocked' && outcome.reason.endsWith('_budget')) throw new OrchestrationStop('partial', outcome.reason);
        if (outcome.status === 'blocked' && verified?.ok !== false) throw new OrchestrationStop('blocked', outcome.reason);
        if (outcome.status === 'cancelled') throw new OrchestrationStop('cancelled', outcome.reason);
        if (completed) return true;
        // Corrections and replans never repeat a task allowed to produce effects.
        if (allowed.some(tool => tool.effect !== 'read')) throw new OrchestrationStop('failed', outcome.reason);
        if (verified?.ok === false) {
          let correct = false;
          await update(next => {
            if (!signal.aborted && next.corrections < limits.corrections && next.used.model < limits.model &&
              next.used.verification < limits.verification &&
              (!definition || (next.tasks[task.id].agentUsed?.model ?? 0) < definition.budget.modelRounds)) {
              next.corrections++;
              next.tasks[task.id].status = 'pending';
              correct = true;
            }
          });
          if (correct) return true;
        }
        if (verified?.ok === false && state().used.verification >= limits.verification) {
          throw new OrchestrationStop('partial', budgetReason('verification'));
        }
        if (verified?.ok !== false) throw new OrchestrationStop(completedTasks().length ? 'partial' : 'failed', outcome.reason);
        return false;
      }

      async function driveReady(ready: readonly OrchestrationTask[]) {
        const first = ready[0];
        if (!first) return undefined;
        const wave = readConcurrency > 1 && state().plan?.kind === 'delegate' && !options.toolPolicy &&
          !state().approval && !state().activeTaskId
          ? readWavePrefix(ready, readConcurrency, task => {
            const record = state().tasks[task.id];
            return record.status === 'pending' && !record.attempts.length && task.toolNames.every(name => {
              const tool = scope.tools.get(name)!;
              return tool.effect === 'read' && tool.permissions.length === 0;
            });
          }) : [];
        if (wave.length < 2) return await runTask(first) ? undefined : first;

        const admitted: { task: OrchestrationTask; execution: AgentExecution }[] = [];
        // Agent lookup, proposal, registration and approval stay serial. Only the leading
        // task can use the factory; additional tasks must already have an eligible agent.
        for (const task of wave) {
          check();
          const { context, tools } = taskScope(task);
          const execution = await agent(task, instructions => context(tools, instructions), admitted.length > 0);
          if (!execution) break;
          admitted.push({ task, execution });
        }
        if (admitted.length < 2) return await runTask(first) ? undefined : first;
        const outcomes = await runReadWave(admitted, signal, async ({ task, execution }, track) => {
          try { return await runTask(task, { execution, track }); } catch (error) {
            if (!(error instanceof OrchestrationStop)) work.abort();
            throw error;
          }
        });
        for (const outcome of outcomes) {
          if (outcome.status === 'rejected' && !(outcome.reason instanceof OrchestrationStop)) throw outcome.reason;
        }
        // Even when the callback drain was interrupted, drivers have finished committing their outcomes.
        check();
        const stopped = outcomes.find(outcome => outcome.status === 'rejected');
        if (stopped?.status === 'rejected') throw stopped.reason;
        const failed = outcomes.findIndex(outcome => outcome.status === 'fulfilled' && !outcome.value);
        return failed < 0 ? undefined : admitted[failed].task;
      }

      try {
        await update(next => {
          next.worker = owner;
          next.status = next.plan && !next.pendingReplan ? 'running' : 'planning';
          if (clarification !== undefined && next.clarification) {
            next.clarifications.push({ question: next.clarification, answer: clarification });
            delete next.clarification;
          }
          if (approval && pending) next.approvalDecisions.push({ approval: pending, decision: approval.decision, persist: approval.persistAgent });
        });
        for (;;) {
          check();
          if (!state().plan || state().pendingReplan) {
            const waiting = await plan();
            if (waiting) return waiting;
          }
          const currentPlan = state().plan!;
          try { validatePlanningDecision(currentPlan, constraints()); } catch {
            throw new OrchestrationStop('blocked', 'Current plan exceeds the host-authorised scope or task limit');
          }
          const tasks = currentPlan.tasks;
          const ready = tasks.filter(task => state().tasks[task.id].status !== 'completed' &&
            task.dependsOn.every(id => state().tasks[id].status === 'completed'));
          const pinnedTask = state().approval?.taskId ?? state().activeTaskId;
          const pinnedIndex = pinnedTask === undefined ? -1 : ready.findIndex(task => task.id === pinnedTask);
          if (pinnedIndex > 0) ready.unshift(...ready.splice(pinnedIndex, 1));
          const failed = await driveReady(ready);
          if (ready.length && !failed) continue;
          if (!ready.length && tasks.every(task => state().tasks[task.id].status === 'completed')) {
            if (state().mode === 'direct') return await settled('completed', 'Direct task verified');
            if (!await reserve('verification')) { check(); throw new OrchestrationStop('partial', budgetReason('verification')); }
            const resourceIds = [...new Set(tasks.flatMap(task => task.resourceIds))];
            const task = { id: 'orchestration-result', objective: state().objective, acceptance: state().acceptance,
              dependsOn: tasks.map(task => task.id), capabilities: [], toolNames: [], resourceIds };
            const turnId = randomUUID();
            const verification = await interruptible(() => options.verify({
              task, objective: task.objective, answer: JSON.stringify(tasks.map(taskResult)),
              resources: structuredClone(Object.fromEntries(resourceIds.map(id => [id, scope.resources[id]]))),
              events: [], sessionId, turnId, signal,
            }));
            if (verification.ok && verification.evidence !== undefined) {
              return await settled('completed', 'Tasks and consolidated result verified', { final: { id: turnId, evidence: verification.evidence } });
            }
            await update(next => { next.reason = verification.reason ?? 'Consolidated result did not verify'; });
          }
          if (state().mode === 'model' && state().replans < limits.replans) {
            await update(next => { next.replans++; next.pendingReplan = true; next.status = 'planning'; },
              { type: 'status', status: 'planning', reason: 'Bounded replan after verification or task failure' });
            continue;
          }
          const reason = failed ? state().tasks[failed.id].reason : state().reason;
          return await settled(completedTasks().length ? 'partial' : 'failed', reason || 'Acceptance criteria not met');
        }
      } catch (error) {
        if (error instanceof OrchestrationStop) return await settled(error.status, error.message);
        // An executor exception after the turn started leaves the durable worker claim and intent for recovery.
        if (state().activeTaskId || state().worker !== owner) throw error;
        return await settled('failed', error instanceof SyntaxError ? 'Malformed model JSON' : 'Invalid or failed orchestration operation');
      } finally { clearTimeout(timer); }
    }
  }

  return {
    run(input) {
      const runId = input.runId ?? randomUUID();
      const objective = asText(input.objective, 'objective', 8000);
      const acceptance = Array.from(input.acceptance, value => asText(value, 'acceptance criterion', 2000));
      if (!acceptance.length || acceptance.length > 32 || new Set(acceptance).size !== acceptance.length) throw new Error('Invalid acceptance criteria');
      const mode = input.mode ?? 'model';
      if (mode !== 'model' && mode !== 'direct') throw new Error('Invalid orchestration mode');
      return launch(runId, input, () => journal.commit(identity(runId), null, {
        version: 1, consumerId, runId, objective, acceptance, mode, createdAt: Date.now(), limits: initialLimits,
        used: { model: 0, tool: 0, verification: 0 }, allocatedAgents: 0, replans: 0, corrections: 0,
        status: 'planning', reason: 'Orchestration created', pendingReplan: false, tasks: {},
        clarifications: [], approvalDecisions: [], events: [], turns: {}, superseded: [], structuredUsage: [],
      }));
    },
    resume(input) {
      return launch(input.runId, input, async () => {
        const entry = await read(input.runId);
        if (!entry) throw new Error('Orchestration run not found');
        return entry;
      }, input);
    },
    async status(runId) {
      const entry = await read(runId);
      return entry && publicSnapshot(entry.value);
    },
    close() {
      if (active.size) throw new Error('Cancel and await active orchestration before closing');
      if (closed) return;
      closed = true;
      if (!options.registry) registry.close();
    },
  };
}
