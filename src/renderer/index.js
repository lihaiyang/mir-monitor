import MonitorPanel from './components/MonitorPanel.vue';
import { setPluginContext } from './api';
import './styles.css';

export function activate(ctx) {
  setPluginContext(ctx);

  ctx.panels.registerGlobal({
    id: 'mir-monitor',
    label: 'Monitor',
    subtitle: '站点巡检',
    icon: '🛰',
    order: 47,
    component: MonitorPanel
  });

  if (ctx.commands?.register) {
    ctx.commands.register({
      id: 'mir-monitor:open',
      label: 'Monitor: 打开站点巡检面板',
      run: () => {
        ctx.panels.activateGlobal('mir-monitor');
      }
    });
  }

  ctx.logger?.info?.('mir-monitor renderer plugin activated');
}

export function deactivate() {
  setPluginContext(null);
}
