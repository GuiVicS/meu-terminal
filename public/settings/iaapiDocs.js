/**
 * iaapiDocs.js
 * Documentação da API da IA, dentro do app. Descreve o que scripts/ai-api/routes.js e runner.js
 * fazem de fato: ao mudar lá, mude aqui.
 */
import { esc } from './addonPanels.js';
import { icon } from '../ui/icons.js';

const code = text => `<div class="ia-code"><button type="button" class="btn" data-ia-copy-code>${icon('copy', 13)} Copiar</button><pre>${esc(text)}</pre></div>`;

export function docsHtml(url, { timeoutSec, perKey, global }) {
    const k = 'SUA_CHAVE';
    return `<div class="ia-docs">
    <h4>Como funciona</h4>
    <p>Cada chamada roda um agente de terminal deste servidor (Claude Code, OpenCode ou Antigravity) com o login que
        já está nele, e devolve a resposta no formato da OpenAI ou da Anthropic. Nada fica guardado entre chamadas:
        envie o histórico inteiro em <code>messages</code>.</p>

    <h4>Começar</h4>
    <ul>
        <li>Na aba <b>Chaves</b>, crie uma chave e copie o segredo (ele aparece uma vez).</li>
        <li>No seu sistema, use o endereço base <code>${esc(url)}</code> e a chave.</li>
        <li>Chame do seu servidor. Não coloque a chave em página web nem em aplicativo distribuído.</li>
    </ul>

    <h4>Autenticação</h4>
    <p><code>Authorization: Bearer ${k}</code> ou <code>x-api-key: ${k}</code>. Não usa sessão nem 2FA.
        Depois de 20 chaves erradas seguidas, o IP é bloqueado por um tempo (padrão: 15 minutos).</p>

    <h4>Endpoints</h4>
    <table>
        <tr><th>Rota</th><th>Para quê</th></tr>
        <tr><td><code>GET /v1/models</code></td><td>Agentes prontos: <code>claude-code</code>, <code>opencode</code>, <code>agy</code> e <code>aleatorio</code>. Com o cabeçalho <code>anthropic-version</code>, responde no formato da Anthropic.</td></tr>
        <tr><td><code>POST /v1/chat/completions</code></td><td>Formato OpenAI.</td></tr>
        <tr><td><code>POST /v1/messages</code></td><td>Formato Anthropic.</td></tr>
    </table>

    <h4>Qual agente e modelo respondem</h4>
    <p>Quem decide é a <b>chave</b>. O campo <code>model</code> da chamada só tem efeito em chave
        <b>Aleatório</b>: <code>claude-code</code>, <code>opencode</code> ou <code>agy</code> escolhe o agente; qualquer
        outro valor sorteia a ordem e passa ao próximo se um falhar antes de responder. O modelo do agente é o da chave.
        A resposta traz o agente usado em <code>model</code> e no cabeçalho <code>x-meuterminal-agente</code>.</p>

    <h4>POST /v1/chat/completions</h4>
    <table>
        <tr><th>Campo</th><th>Uso</th></tr>
        <tr><td><code>messages</code></td><td>Obrigatório, com ao menos uma de <code>role: "user"</code>; até 500. Papéis <code>system</code>, <code>developer</code>, <code>user</code>, <code>assistant</code>, <code>tool</code>.</td></tr>
        <tr><td><code>model</code></td><td>Ver acima.</td></tr>
        <tr><td><code>stream</code></td><td><code>true</code> = resposta em pedaços (SSE), terminando em <code>data: [DONE]</code>.</td></tr>
        <tr><td><code>stream_options.include_usage</code></td><td>Manda o consumo antes do fim.</td></tr>
        <tr><td><code>response_format</code></td><td><code>json_object</code> ou <code>json_schema</code>: a resposta é validada como JSON (no stream, chega de uma vez). O esquema é passado ao agente como instrução, sem validação campo a campo.</td></tr>
    </table>
    ${code(`curl ${url}/chat/completions \\
  -H "Authorization: Bearer ${k}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"aleatorio","messages":[
        {"role":"system","content":"Você é um atendente."},
        {"role":"user","content":"Olá!"}]}'`)}
    <p>Resposta:</p>
    ${code(`{
  "id": "chatcmpl-…",
  "object": "chat.completion",
  "model": "claude-code",
  "choices": [{ "index": 0, "finish_reason": "stop",
    "message": { "role": "assistant", "content": "Olá! Como posso ajudar?" } }],
  "usage": { "prompt_tokens": 20, "completion_tokens": 8, "total_tokens": 28 }
}`)}

    <h4>POST /v1/messages</h4>
    <p>Campos: <code>messages</code> (obrigatório, até 500), <code>system</code>, <code>stream</code> e <code>model</code>.
        <code>max_tokens</code> é aceito e ignorado.</p>
    ${code(`curl ${url}/messages \\
  -H "x-api-key: ${k}" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"aleatorio","max_tokens":1024,"messages":[{"role":"user","content":"Olá!"}]}'`)}

    <h4>SDKs</h4>
    <p>Python (OpenAI):</p>
    ${code(`from openai import OpenAI

ia = OpenAI(base_url="${url}", api_key="${k}", timeout=${timeoutSec + 30})
r = ia.chat.completions.create(model="aleatorio", messages=[{"role": "user", "content": "Olá!"}])
print(r.choices[0].message.content)`)}
    <p>Node (OpenAI), com stream:</p>
    ${code(`import OpenAI from 'openai';

const ia = new OpenAI({ baseURL: '${url}', apiKey: '${k}' });
const stream = await ia.chat.completions.create({ model: 'aleatorio', stream: true, messages: [{ role: 'user', content: 'Olá!' }] });
for await (const parte of stream) process.stdout.write(parte.choices[0]?.delta?.content || '');`)}
    <p>Node (Anthropic): o endereço vai sem o <code>/v1</code>.</p>
    ${code(`import Anthropic from '@anthropic-ai/sdk';

const ia = new Anthropic({ baseURL: '${url.replace(/\/v1$/, '')}', apiKey: '${k}' });
const r = await ia.messages.create({ model: 'aleatorio', max_tokens: 1024, messages: [{ role: 'user', content: 'Olá!' }] });
console.log(r.content[0].text);`)}

    <h4>O que não é suportado</h4>
    <ul>
        <li>Imagens (são trocadas por "[imagem omitida]").</li>
        <li><code>tools</code> / chamada de funções, embeddings, áudio.</li>
        <li><code>temperature</code>, <code>top_p</code>, <code>max_tokens</code>, <code>stop</code>, <code>n</code>: ignorados.</li>
    </ul>

    <h4>Limites deste servidor</h4>
    <ul>
        <li>${perKey} chamadas ao mesmo tempo por chave e ${global} no total.</li>
        <li>Tempo máximo por chamada: ${timeoutSec} s. Configure o seu cliente com um tempo maior.</li>
        <li>Corpo de até 20 MB.</li>
        <li>O consumo em <code>usage</code> é estimado quando o agente não informa.</li>
    </ul>

    <h4>Pasta e ferramentas</h4>
    <p>Sem pasta na chave, cada chamada usa uma pasta temporária, apagada no fim. Com <b>Permitir ferramentas</b>
        desligado, o agente só escreve texto. Ligado, ele executa comandos e altera arquivos deste servidor sem pedir
        permissão: quem tiver a chave controla o servidor.</p>

    <h4>Erros</h4>
    <table>
        <tr><th>Código</th><th>Motivo</th></tr>
        <tr><td>400</td><td>Corpo inválido ou falta <code>messages</code> de usuário.</td></tr>
        <tr><td>401</td><td>Chave ausente, errada ou revogada.</td></tr>
        <tr><td>404</td><td>Rota <code>/v1</code> inexistente.</td></tr>
        <tr><td>413</td><td>Corpo acima de 20 MB.</td></tr>
        <tr><td>429</td><td>Limite de chamadas simultâneas, limite de uso do agente ou IP bloqueado.</td></tr>
        <tr><td>500</td><td>O agente falhou (a mensagem diz o motivo, ex.: sem login).</td></tr>
        <tr><td>503</td><td>Agente não instalado ou nenhum pronto.</td></tr>
        <tr><td>504</td><td>Passou do tempo máximo.</td></tr>
    </table>
    <p>Corpo do erro: <code>{"error":{"message","type","code"}}</code> (OpenAI) ou
        <code>{"type":"error","error":{"type","message"}}</code> (Anthropic). Depois que o stream começou, o erro chega
        como um evento dentro dele.</p>
    </div>`;
}
