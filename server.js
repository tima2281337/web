const express = require('express');
const app = express();
const http = require('http');
const { Server } = require('socket.io');

const server = http.createServer(app);
const io = new Server(server);

const mysql = require('mysql2/promise');
const session = require('express-session');
const passport = require('passport');
const SteamStrategy = require('passport-steam').Strategy;

const { GameDig } = require('gamedig');

const port = 3000;

const pool = mysql.createPool({
    host: 'localhost',      // Так как база на этом же сервере
    user: 'cs2_user',       // Тот юзер, которого мы создали
    password: '197129',
    database: 'cs2_stats',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

// Проверка связи при запуске
pool.getConnection()
    .then(conn => {
        console.log('[DB] Подключение к MariaDB успешно!');
        conn.release();
    })
    .catch(err => console.error('[DB] Ошибка подключения:', err));


app.set('view engine', 'ejs');
app.use(express.static('public'));


const myServers = [
    { name: "GNOMECS #1 | PUBLIC", host: '127.0.0.1', port: 27015 },
    { name: "GNOMECS #2 | RETAKE", host: '127.0.0.1', port: 27016 },
    { name: "GNOMECS #3 | DEATHMATCH", host: '127.0.0.1', port: 27017 },
    { name: "GNOMECS #4 | SURF", host: '46.174.54.176', port: 27016 }
];

async function getServersData(serversToQuery) {
    const promises = serversToQuery.map(async (srv) => {
        try {
            const state = await GameDig.query({
                type: 'csgo',
                host: srv.host,
                port: srv.port,
                maxRetries: 1,
                socketTimeout: 1500
            });
            return {
                name: srv.name,
                map: state.map,
                players: state.players.length,
                maxplayers: state.maxplayers,
                connectUrl: `steam://connect/${srv.host}:${srv.port}`,
                isOnline: true
            };
        } catch (e) {
            return {
                name: srv.name,
                map: "Offline",
                players: 0,
                maxplayers: 0,
                connectUrl: `steam://connect/${srv.host}:${srv.port}`,
                isOnline: false
            };
        }
    });

    return await Promise.all(promises);
}

app.use(session({
    secret: 'gnomecs-secret-key',
    resave: false,
    saveUninitialized: false
}));

app.use(passport.initialize());
app.use(passport.session());

passport.use(new SteamStrategy({
    returnURL: 'http://gnomecs.cs.ru/auth/steam/return',
    realm: 'http://gnomecs.cs.ru/',
    apiKey: '9AECD114555CA47760D4925DCEA40AF4'
},
    async function (identifier, profile, done) {
        try {
            // Пример: сохраняем или обновляем юзера в базе при входе
            await pool.execute(
                'INSERT INTO players (steamid64, nickname, last_seen) VALUES (?, ?, NOW()) ' +
                'ON DUPLICATE KEY UPDATE nickname = ?, last_seen = NOW()',
                [profile.id, profile.displayName, profile.displayName]
            );
            return done(null, profile);
        } catch (e) {
            console.error('Ошибка сохранения юзера:', e);
            return done(e, null);
        }
    }
));

passport.serializeUser((user, done) => { done(null, user); });
passport.deserializeUser((obj, done) => { done(null, obj); });

app.use((req, res, next) => {
    res.locals.user = req.user || null;
    next();
});

app.get('/auth/steam', passport.authenticate('steam', { failureRedirect: '/' }));

app.get('/auth/steam/return', passport.authenticate('steam', { failureRedirect: '/' }), (req, res) => {
    res.redirect('/');
});

app.get('/logout', (req, res) => {
    req.logout(() => { res.redirect('/'); });
});

app.get('/', (req, res) => {
    res.render('index', { myServers: myServers });
});

app.get('/servers', (req, res) => {
    res.render('servers', { myServers: myServers });
});

app.get('/api/servers', async (req, res) => {
    let data = await getServersData(myServers);

    if (req.query.onlineOnly === 'true') {
        data = data.filter(srv => srv.isOnline);
    }

    data.sort((a, b) => {
        if (a.isOnline && !b.isOnline) return -1;
        if (!a.isOnline && b.isOnline) return 1;
        return 0;
    });

    const limit = req.query.limit;
    if (limit) {
        data = data.slice(0, parseInt(limit));
    }

    res.json(data);
});

app.get('/api/server/:id', async (req, res) => {
    const id = parseInt(req.params.id);
    const srv = myServers[id];

    try {
        const state = await GameDig.query({
            type: 'csgo',
            host: srv.host,
            port: srv.port,
            maxRetries: 1,
            socketTimeout: 1500
        });
        res.json({
            name: srv.name,
            map: state.map,
            players: state.players.length,
            maxplayers: state.maxplayers,
            connectUrl: `steam://connect/${srv.host}:${srv.port}`,
            isOnline: true
        });
    } catch (e) {
        console.log(`[GameDig Error - ${srv.host}:${srv.port}]:`, e.message);
        res.json({
            name: srv.name,
            map: "Выключен",
            players: 0,
            maxplayers: 0,
            connectUrl: `steam://connect/${srv.host}:${srv.port}`,
            isOnline: false
        });
    }
});

io.on('connection', async (socket) => {
    // При подключении отправляем последние 20 сообщений
    try {
        const [rows] = await pool.query('SELECT * FROM chat_messages ORDER BY id DESC LIMIT 20');
        socket.emit('chat history', rows.reverse());
    } catch (e) { console.error(e); }

    socket.on('chat message', async (msg) => {
        // Проверяем, авторизован ли пользователь через сессию
        const session = socket.request.session; // Понадобится доп. настройка для доступа к сессии в сокетах
        // Для простоты пока используем данные, которые шлет клиент, но в идеале берем из req.user

        if (msg.text.trim().length > 0) {
            try {
                await pool.execute(
                    'INSERT INTO chat_messages (steamid64, nickname, avatar, message) VALUES (?, ?, ?, ?)',
                    [msg.steamid, msg.nickname, msg.avatar, msg.text]
                );
                io.emit('chat message', msg); // Рассылаем всем
            } catch (e) { console.error(e); }
        }
    });
});

server.listen(port, () => {
    console.log(`[GNOMECS] Сервер запущен на http://localhost:${port}`);
});


