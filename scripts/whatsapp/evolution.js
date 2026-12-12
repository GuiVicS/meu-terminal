/**
 * evolution.js
 * Cliente mínimo da Evolution API v2 (WhatsApp): enviar texto/mídia, ler mensagens de um grupo,
 * baixar mídia recebida e listar grupos. A chave nunca aparece nas mensagens de erro.
 */

class EvolutionError extends Error {
    constructor(message, status = 502) {
        super(message);
        this.status = status;
    }
}

class EvolutionClient {
    /**
     * @param {{ url: string, apiKey: string, instance: string, timeoutMs?: number }} cfg
     */
    constructor({ url, apiKey, instance, timeoutMs = 60000 }) {
        if (!url || !apiKey || !instance) throw new EvolutionError('Preencha endereço, chave e instância da Evolution.', 400);
        this.base = String(url).replace(/\/+$/, '');
        this.apiKey = String(apiKey);
        this.instance = encodeURIComponent(String(instance));
        this.timeoutMs = timeoutMs;
    }

    async call(method, route, body, { timeoutMs = this.timeoutMs } = {}) {
        let res;
        try {
            res = await fetch(this.base + route, {
                method,
                headers: { apikey: this.apiKey, 'Content-Type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (e) {
            throw new EvolutionError(`Evolution fora do ar ou inacessível (${e.name === 'TimeoutError' ? 'tempo esgotado' : e.message}).`);
        }
        const raw = await res.text();
        let data;
        try { data = JSON.parse(raw); } catch { data = raw; }
        if (!res.ok) {
            const detail = typeof data === 'object' ? JSON.stringify(data?.response?.message || data?.message || data) : String(data);
            throw new EvolutionError(`Evolution respondeu ${res.status}: ${detail.slice(0, 200)}`, res.status === 401 ? 400 : 502);
        }
        return data;
    }

    connectionState() {
        return this.call('GET', `/instance/connectionState/${this.instance}`);
    }

    async groups() {
        const list = await this.call('GET', `/group/fetchAllGroups/${this.instance}?getParticipants=false`, undefined, { timeoutMs: 120000 });
        return (Array.isArray(list) ? list : []).map(g => ({ id: g.id, name: g.subject || g.id, size: g.size || null }))
            .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    }

    /** Últimas mensagens de uma conversa (mais novas primeiro, como a Evolution devolve). */
    async recentMessages(remoteJid, count = 20, page = 1) {
        const data = await this.call('POST', `/chat/findMessages/${this.instance}`, {
            where: { key: { remoteJid } }, page, offset: count,
        });
        return data?.messages?.records || [];
    }

    /** quoted: { key, message } da mensagem respondida (aparece como "respondendo a"). */
    sendText(number, text, { quoted = null } = {}) {
        return this.call('POST', `/message/sendText/${this.instance}`, quoted ? { number, text, quoted } : { number, text });
    }

    /** media: base64 (sem prefixo data:) ou URL. */
    sendMedia(number, { mediatype, mimetype, media, fileName, caption = '' }) {
        return this.call('POST', `/message/sendMedia/${this.instance}`, { number, mediatype, mimetype, media, fileName, caption }, { timeoutMs: 180000 });
    }

    sendAudio(number, audio) {
        return this.call('POST', `/message/sendWhatsAppAudio/${this.instance}`, { number, audio }, { timeoutMs: 180000 });
    }

    /** Reação (✅, 🎧...) numa mensagem recebida. */
    react(key, emoji) {
        return this.call('POST', `/message/sendReaction/${this.instance}`, { key, reaction: emoji });
    }

    /** Mídia de uma mensagem recebida: { base64, mimetype, fileName? }. */
    downloadMedia(messageId) {
        return this.call('POST', `/chat/getBase64FromMediaMessage/${this.instance}`, {
            message: { key: { id: messageId } }, convertToMp4: false,
        }, { timeoutMs: 180000 });
    }
}

module.exports = { EvolutionClient, EvolutionError };
