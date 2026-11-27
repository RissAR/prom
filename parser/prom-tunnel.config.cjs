// Тунелі основного сервера до допоміжних — запасний вихід у Prom (22.11.2026).
//
// Коли Prom блокує адресу основного сервера, запити до my.prom.ua (ціни, товари,
// замовлення, баланс, відгуки) ідуть через один із цих тунелів — з адреси допоміжного
// сервера. Який саме обрано — App\Support\PromShliakh і команда prom:dostup.
//
// ПЕРЕЛІК ТУНЕЛІВ НЕ ПИШЕТЬСЯ ТУТ РУКАМИ. Його складає команда
//   php artisan prom:tuneli
// з таблиці серверів читання й кладе у storage/app/prom-tunnels.json; вона ж запускає
// процеси в pm2 і прибирає зайві. Новий сервер = підключити читача + запустити цю команду.
//
// Порти слухають лише 127.0.0.1: ззовні до них не дістатись.
const fs = require('fs');
const path = require('path');

let tuneli = [];
try {
  tuneli = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'storage', 'app', 'prom-tunnels.json'), 'utf8'));
} catch (e) {
  tuneli = [];
}

module.exports = {
  apps: tuneli.map((t) => ({
    name: t.name,
    script: '/usr/bin/ssh',
    interpreter: 'none',
    args: [
      '-N',
      '-D', `127.0.0.1:${t.port}`,
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new',
      `root@${t.host}`,
    ],
    autorestart: true,
    restart_delay: 5000,
    max_restarts: 100000,
  })),
};
