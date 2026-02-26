/**
 * AI Service
 * Handles agent communication and response generation
 * Integrated with Database Service for data persistence
 */

import { Agent, getAgentById } from '../data/agents';
import { MasterContext } from '../data/intelligence';
import { orchestratorEngine, RoutingResult, FactCheckResult } from './orchestratorEngine';
import { databaseService, MessageRecord } from './databaseService';
import { databaseContextService, getAgentContext, recordLearning } from './databaseContextService';

export interface AIResponse {
  agentId: string;
  agentName: string;
  cluster: string;
  content: string;
  rawOutput: string;
  factCheckResult: FactCheckResult;
  confidence: number;
  timestamp: string;
}

export interface MessageRequest {
  userInput: string;
  brandId?: string;
  context?: MasterContext;
  forceAgent?: string; // Force specific agent
  attachments?: Array<{ name: string; type: string; size: number; data?: string }>;
}

class AIService {
  private conversationHistory: AIResponse[] = [];
  private masterContext: MasterContext | null = null;
  // Per-agent conversation history for multi-turn context
  private chatHistories: Map<string, Array<{ role: 'user' | 'assistant'; content: string }>> = new Map();

  /**
   * Initialize service with brand context
   */
  initialize(context: MasterContext): void {
    this.masterContext = context;
    orchestratorEngine.setMasterContext(context);
  }

  /**
   * Safely save to database without blocking the response flow
   */
  private async safeSave(operation: () => Promise<any>, label: string): Promise<void> {
    try {
      await operation();
    } catch (err) {
      console.warn(`[AI Service] Non-blocking DB save failed (${label}):`, err);
    }
  }

  /**
   * Process user message and generate response
   */
  async processMessage(request: MessageRequest): Promise<AIResponse> {
    console.log('[AIService] processMessage called', request);

    // 1. SET CONTEXT (Step 1: Analyze Intent)
    if (request.context && Object.keys(request.context).length > 0) {
      this.initialize(request.context);
    }

    if (!this.masterContext) {
      console.warn('[AI Service] Master Context not initialized. Using default fallback.');
      this.masterContext = {
        brandId: 'temp_guest',
        brandNameTh: 'ลูกค้าทั่วไป',
        brandNameEn: 'Guest Brand',
        industry: 'ธุรกิจทั่วไป',
        coreUSP: ['บริการคุณภาพ'],
        visualStyle: { primaryColor: '#5E9BEB', moodKeywords: ['professional'] },
        targetAudience: 'ผู้ใช้งานทั่วไป',
        toneOfVoice: 'professional',
        createdAt: new Date().toISOString(),
        lastUpdated: new Date().toISOString(),
        isDefault: true
      } as any;
      orchestratorEngine.setMasterContext(this.masterContext as MasterContext);
    }

    const context = this.masterContext as MasterContext;
    const brandIdStr = request.brandId || context.brandId || '1';
    const numericBrandId = parseInt(String(brandIdStr)) || 1;

    // Save user message (non-blocking)
    const userMessage: MessageRecord = {
      brandId: numericBrandId,
      role: 'user',
      content: request.userInput,
      attachments: request.attachments?.map(f => ({ name: f.name, type: f.type, size: f.size })),
      createdAt: new Date()
    };
    this.safeSave(() => databaseService.saveMessage(userMessage), 'user message');

    // 2. ROUTE JOB (Step 2)
    let routingResult: RoutingResult;
    if (request.forceAgent) {
      const forcedAgent = getAgentById(request.forceAgent);
      if (forcedAgent) {
        routingResult = {
          primaryAgent: forcedAgent.id,
          secondaryAgents: [],
          confidence: 1.0,
          reasoning: `Forced to agent: ${forcedAgent.name}`,
          agent: forcedAgent,
          cluster: forcedAgent.cluster,
          validationRules: [],
          anticopycat: { needsDedup: false, skipAgents: [] }
        };
      } else {
        routingResult = orchestratorEngine.route(request.userInput);
      }
    } else {
      routingResult = orchestratorEngine.route(request.userInput);
    }

    if (!routingResult.agent) {
      console.error('[AIService] Routing failed - no agent found');
      throw new Error('Could not route to appropriate agent');
    }

    const agent = routingResult.agent!;
    console.log('[AIService] Routed to agent:', agent.name);

    // 3. SOFT ADVISORY ONLY — ไม่มี hard block ทุก agent ทำงานได้ทันที
    let workflowAdvisory = '';
    const softAdvisoryMap: Record<string, string> = {
      'content-creator': '💡 ถ้ายังไม่มีข้อมูลแบรนด์ คุยกับ 🏷️ น้องแบรนด์ก่อนจะช่วยให้คอนเทนต์ตรงกลุ่มลูกค้ามากขึ้นนะคะ',
      'campaign-planner': '💡 ถ้าอยากรู้ว่าคู่แข่งทำอะไรอยู่ 🔭 น้องดูตลาดช่วยได้ก่อนวางแผนค่ะ',
      'market-insight': '💡 เมื่อได้ข้อมูลตลาดแล้ว 📅 น้องแพลนช่วยวางแผนแคมเปญต่อได้เลยค่ะ',
    };
    const softHint = softAdvisoryMap[agent.id];
    if (softHint) workflowAdvisory = '\n\n---\n' + softHint;

    // Fetch database context
    const dbContext = await getAgentContext(numericBrandId, agent.cluster);

    // 4. EXECUTE (Step 4)
    console.log('[AIService] Generating agent response...');
    let agentResponse = await this.generateAgentResponse(
      agent,
      request.userInput,
      context,
      dbContext
    );

    // 5. VALIDATE OUTPUT (Step 4 -> 5)
    // Try to parse JSON if structured output is expected
    let parsedOutput = agentResponse;
    try {
      if (agentResponse.trim().startsWith('{')) {
        parsedOutput = JSON.parse(agentResponse);
      }
    } catch (e) {
      console.warn('[AIService] Response is not valid JSON, validating as string');
    }

    let validationResult = orchestratorEngine.validate(agent.id, parsedOutput);

    // Smart Retry
    if (!validationResult.passed && !agentResponse.includes('[System Note:')) {
      console.log(`[AIService] Validation failed (Score: ${validationResult.score}). Retrying...`);
      agentResponse = await this.generateAgentResponse(
        agent,
        `${request.userInput}\n\n[System Note: ผลลัพธ์ก่อนหน้าไม่ผ่านเกณฑ์การตรวจสอบ กรุณาปรับปรุงดังนี้: ${validationResult.recommendations.join(', ')}]`,
        context,
        dbContext
      );
      validationResult = orchestratorEngine.validate(agent.id, agentResponse);
    }

    // 6. STORE & LEARN (Step 6)
    orchestratorEngine.markAgentCompleted(agent.id);

    const legacyFactCheck: FactCheckResult = {
      valid: validationResult.passed,
      violations: validationResult.issues.filter(i => i.severity === 'critical').map(i => i.message),
      warnings: validationResult.issues.filter(i => i.severity === 'warning').map(i => i.message),
      recommendations: validationResult.recommendations
    };

    const aiResponse: AIResponse = {
      agentId: agent.id,
      agentName: agent.name,
      cluster: agent.cluster,
      content: this.formatResponse(agentResponse, legacyFactCheck) + workflowAdvisory,
      rawOutput: agentResponse,
      factCheckResult: legacyFactCheck,
      confidence: routingResult.confidence,
      timestamp: new Date().toISOString()
    };

    // Save agent message (non-blocking)
    const agentMessage: MessageRecord = {
      brandId: numericBrandId,
      role: 'agent',
      agentId: agent.id,
      agentName: agent.name,
      content: aiResponse.content,
      confidence: routingResult.confidence,
      validationResults: legacyFactCheck as any,
      createdAt: new Date()
    };
    this.safeSave(() => databaseService.saveMessage(agentMessage), 'agent response');

    // Agent Learning (non-blocking)
    const insight = this.extractInsightFromResponse(agent.id, request.userInput, agentResponse);
    if (insight) {
      const fieldsUsed = dbContext
        ? databaseContextService.getFieldsUsedByAgent(agent.id, dbContext)
        : [];

      this.safeSave(
        () => recordLearning(
          numericBrandId,
          agent.id,
          agent.name,
          insight,
          fieldsUsed,
          routingResult.confidence
        ),
        'agent learning'
      );
    }

    this.conversationHistory.push(aiResponse);
    return aiResponse;
  }

  /**
   * Generate agent response via API or fallback
   */
  private async generateAgentResponse(
    agent: Agent,
    userInput: string,
    context: MasterContext,
    dbContext?: any
  ): Promise<string> {
    try {
      return await this.callClaudeAPI(agent, userInput, context, dbContext);
    } catch (apiError: any) {
      console.warn('[AIService] Claude API failed, using fallback:', apiError.message);
      const text = this.generateFallbackResponse(agent.id, userInput, context, dbContext);
      return `[System Note: ระบบใช้โหมดออฟไลน์ กรุณาตรวจสอบ API Key]\n\n${text}`;
    }
  }

  /**
   * Actual API Call to Claude — includes conversation history for multi-turn context
   */
  private async callClaudeAPI(
    agent: Agent,
    userInput: string,
    context: MasterContext,
    dbContext?: any
  ): Promise<string> {
    const model = (import.meta as any).env?.VITE_CLAUDE_MODEL || 'claude-haiku-4-5-20251001';
    const contextMsg = this.buildContextMessage(agent, context, dbContext);

    // Get per-agent conversation history (last 10 turns max)
    const agentHistory = this.chatHistories.get(agent.id) || [];
    const recentHistory = agentHistory.slice(-10);

    // Build messages array: prior turns + new user message
    // ── กฎ: Claude API ต้องการ messages ที่สลับ user/assistant เสมอ ──
    // ── ครั้งแรก: inject context ใน system prompt แล้ว (agent.systemPrompt) ──
    // ── ครั้งต่อไป: ส่ง history ตามลำดับ + user message ใหม่ ──
    const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];

    if (recentHistory.length === 0) {
      // ── รอบแรก: เพิ่ม brand context ต่อท้าย userInput ──
      messages.push({ role: 'user', content: `${contextMsg}\n\n---\nคำถาม: ${userInput}` });
    } else {
      // ── รอบต่อไป: ส่ง history เดิม + user ใหม่ ──
      // Ensure history starts with user role (Claude API requirement)
      let validHistory = [...recentHistory];
      if (validHistory[0]?.role !== 'user') {
        validHistory = validHistory.slice(1); // ตัด orphan assistant ออก
      }
      // Ensure alternating roles (trim tail if needed)
      const trimmed: typeof validHistory = [];
      for (const msg of validHistory) {
        const last = trimmed[trimmed.length - 1];
        if (!last || last.role !== msg.role) trimmed.push(msg);
      }
      messages.push(...trimmed);
      messages.push({ role: 'user', content: userInput });
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    // Support user-provided API key: env var first, then localStorage (UI settings)
    const userApiKey = (import.meta.env.VITE_ANTHROPIC_API_KEY as string | undefined)
      || (typeof localStorage !== 'undefined' ? localStorage.getItem('socialFactory_anthropicKey') : null);
    const apiUrl = userApiKey ? 'https://api.anthropic.com/v1/messages' : '/api/anthropic/v1/messages';
    const apiHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
    if (userApiKey) {
      apiHeaders['x-api-key'] = userApiKey;
      apiHeaders['anthropic-version'] = '2023-06-01';
      apiHeaders['anthropic-dangerous-direct-browser-access'] = 'true';
    }

    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          system: agent.systemPrompt,
          messages
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        const error = await response.text();
        throw new Error(`Claude API error (${response.status}): ${error}`);
      }

      const data = await response.json() as any;
      const assistantText = data.content?.find((b: any) => b.type === 'text')?.text || 'ไม่ได้รับคำตอบ';

      // Save to per-agent history for next turn
      const updatedHistory = [...agentHistory, { role: 'user' as const, content: userInput }, { role: 'assistant' as const, content: assistantText }];
      this.chatHistories.set(agent.id, updatedHistory.slice(-20)); // keep last 20 messages

      return assistantText;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Build smart context message — comprehensive brand context for all agents
   */
  private buildContextMessage(agent: Agent, context: MasterContext, dbContext?: any): string {
    const usps = Array.isArray(context.coreUSP) ? context.coreUSP : [context.coreUSP];
    const isDefaultBrand = context.isDefault === true;
    const hasRealData = !isDefaultBrand && context.brandNameTh && context.brandNameTh !== 'ลูกค้าทั่วไป';

    // ── Brand context (ส่งให้ทุก agent เหมือนกัน) ──────────────────────────
    let msg = `## ข้อมูลธุรกิจของผู้ใช้
- ชื่อธุรกิจ/แบรนด์: ${context.brandNameTh}${context.brandNameEn ? ` (${context.brandNameEn})` : ''}
- ประเภทธุรกิจ: ${context.industry || 'ไม่ระบุ'}
- จุดเด่นของสินค้า/บริการ: ${usps.filter(Boolean).join(', ') || 'ยังไม่ได้บอก'}
- ลูกค้าหลัก: ${context.targetAudience || 'ยังไม่ได้บอก'}
- โทนการพูด: ${context.toneOfVoice || 'เป็นกันเอง'}`;

    if (context.visualStyle?.primaryColor) {
      msg += `
- สีแบรนด์: ${context.visualStyle.primaryColor}`;
    }

    const comps = context.competitors || dbContext?.competitors || [];
    if (comps.length) msg += `
- คู่แข่งที่รู้จัก: ${comps.join(', ')}`;

    if (context.forbiddenWords?.length) {
      msg += `
- คำที่ห้ามใช้: ${context.forbiddenWords.join(', ')}`;
    }

    // ── Status note ──────────────────────────────────────────────────────────
    if (!hasRealData) {
      msg += `

⚠️ ผู้ใช้ยังไม่ได้กรอกข้อมูลธุรกิจ — ถ้าต้องใช้ข้อมูลเฉพาะ ให้ถามผู้ใช้ก่อน 1-2 คำถามสั้นๆ`;
    }

    // ── Instructions (ใช้ภาษาคน ไม่ใช่ corporate) ───────────────────────────
    msg += `

## สิ่งที่คุณต้องทำ
1. ตอบภาษาไทยเสมอ คำ English ได้เฉพาะที่คนทั่วไปรู้จัก เช่น brand, content, online
2. ใช้ข้อมูลธุรกิจด้านบนประกอบการตอบ ถ้าไม่มีข้อมูลพอ ให้ถามก่อน
3. สร้าง output ที่ copy ไปใช้งานได้เลย ไม่ใช่แค่อธิบายทฤษฎี
4. ถามสั้นๆ ทีละ 1-2 คำถาม อย่าถามทีเดียวหลายข้อ
5. ตอบตรงๆ ไม่พูดวน ไม่เกริ่นยาว`;

    return msg;
  }

  /**
   * Insight extraction logic
   */
  private extractInsightFromResponse(agentId: string, input: string, response: string): string | null {
    if (!response || response.length < 50) return null;
    const lowInput = input.toLowerCase();

    // Phase 1 agent IDs
    if (agentId === 'market-insight') return 'Market analysis insight recorded';
    if (agentId === 'content-creator') return 'Content strategy pattern identified';
    if (agentId === 'campaign-planner') return 'Campaign plan created';
    if (agentId === 'brand-builder') return 'Brand profile updated';
    if (agentId === 'advisor') return 'General advisory recorded';

    return `${agentId} processed: ${input.substring(0, 50)}...`;
  }

  // --- Fallback Generator (used when API is unavailable) ---

  private generateFallbackResponse(agentId: string, input: string, context: MasterContext, dbContext?: any): string {
    const brand = context.brandNameTh || 'แบรนด์ของคุณ';
    const industry = context.industry || 'ธุรกิจ';
    const usps = Array.isArray(context.coreUSP) ? context.coreUSP.join(', ') : (context.coreUSP || 'คุณภาพดี');
    const audience = context.targetAudience || 'กลุ่มเป้าหมาย';
    const tone = context.toneOfVoice || 'professional';
    const mood = context.visualStyle?.moodKeywords?.join(', ') || 'modern';

    const templates: Record<string, string> = {
      'brand-builder': `🏷️ **สร้างแบรนด์สำหรับ ${brand}**\n\n**คำถามของคุณ:** ${input}\n\n**สิ่งที่ต้องรู้เพื่อสร้างแบรนด์:**\n- ชื่อธุรกิจ: ${brand}\n- จุดเด่น: ${usps}\n- กลุ่มลูกค้า: ${audience}\n\n⚠️ ระบบออฟไลน์ กรุณาตรวจสอบ API Key เพื่อให้น้องแบรนด์ช่วยได้จริง`,

      'content-creator': `✍️ **ไอเดียคอนเทนต์สำหรับ ${brand}**\n\n**คำถามของคุณ:** ${input}\n\n**ตัวอย่าง Hook:**\n"[ปัญหาที่ ${audience} เจอ] — ${brand} มีคำตอบ"\n\n**จุดเด่นที่โพสต์ได้:**\n- ${usps}\n\n⚠️ ระบบออฟไลน์ กรุณาตรวจสอบ API Key`,

      'campaign-planner': `📅 **โครงสร้างแคมเปญสำหรับ ${brand}**\n\n**คำถามของคุณ:** ${input}\n\n**แนวทางเบื้องต้น:**\n- สัปดาห์ 1: ปูพื้น ให้คนรู้จัก ${brand}\n- สัปดาห์ 2: แสดงจุดเด่น "${usps}"\n- สัปดาห์ 3: ปิดการขาย / CTA\n\n⚠️ ระบบออฟไลน์ กรุณาตรวจสอบ API Key`,

      'market-insight': `🔭 **ภาพรวมตลาดสำหรับ ${brand}**\n\n**คำถามของคุณ:** ${input}\n\n**สิ่งที่ควรดู:**\n- คู่แข่งในวงการ ${industry}\n- โอกาสที่คู่แข่งยังไม่ได้ทำ\n- จุดเด่นของ ${brand}: ${usps}\n\n⚠️ ระบบออฟไลน์ กรุณาตรวจสอบ API Key`,

      'advisor': `💬 **คำตอบสำหรับ ${brand}**\n\n**คำถามของคุณ:** ${input}\n\nฉันพร้อมช่วยแล้วค่ะ แต่ตอนนี้ระบบออฟไลน์อยู่ กรุณาตรวจสอบ API Key เพื่อให้น้องตอบได้ค่ะ\n\n⚠️ ระบบออฟไลน์ กรุณาตรวจสอบ API Key`,
    };

        return templates[agentId] || `💬 ได้รับคำถาม: "${input}"\n\nแบรนด์: ${brand} | อุตสาหกรรม: ${industry}\nUSP: ${usps}\n\n⚠️ ระบบออฟไลน์ กรุณาตรวจสอบ API Key เพื่อรับคำตอบจริงจาก Claude AI`;
  }

  private formatResponse(response: string, factCheck: FactCheckResult): string {
    let formatted = response;
    if (!factCheck.valid && factCheck.violations.length) {
      formatted += `\n\n⚠️ คำเตือน: ${factCheck.violations.join(', ')}`;
    }
    return formatted;
  }

  getConversationHistory(): AIResponse[] { return this.conversationHistory; }
  clearHistory(): void {
    this.conversationHistory = [];
    this.chatHistories.clear();
  }
  clearAgentHistory(agentId: string): void {
    this.chatHistories.delete(agentId);
  }
}

export const aiService = new AIService();
