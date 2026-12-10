/**
 * serviceWorker.js
 * Registra o service worker (rede primeiro; ver public/service-worker.js). Ele existe para o app
 * ser instalável, para as notificações push e para abrir sem conexão. Não há mais aviso de
 * "atualização disponível": cada carregamento já vem com o código mais novo do servidor.
 */
export default class ServiceWorkerManager {
    constructor() {
        this.basePath = window.appConfig?.basePath || '';
    }

    /** @param {Function} [updateVersionDisplayCallback] - recebe a versão do app */
    initialize(updateVersionDisplayCallback) {
        if (updateVersionDisplayCallback && window.appConfig?.version) updateVersionDisplayCallback(window.appConfig.version);
        if (!('serviceWorker' in navigator)) return;
        const version = window.appConfig?.version || 'dev';
        const url = this.joinPath(`service-worker.js?v=${encodeURIComponent(version)}`);
        // updateViaCache 'none': o navegador nunca usa a cópia HTTP do worker ao procurar atualização
        navigator.serviceWorker.register(url, { updateViaCache: 'none' })
            .then(reg => {
                // App aberto por muito tempo: procura worker novo ao voltar para a aba
                document.addEventListener('visibilitychange', () => {
                    if (document.visibilityState === 'visible') reg.update().catch(() => {});
                });
            })
            .catch(error => console.warn('Service worker não registrado:', error));
    }

    joinPath(file) {
        const clean = file.replace(/^\/+/, '');
        const base = this.basePath.replace(/\/+$/, '');
        return base ? `${base}/${clean}` : clean;
    }
}
