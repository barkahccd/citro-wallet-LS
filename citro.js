const fs = require('fs');

const BASE_URL = "https://citrobot.info/api/v1";
const ENABLE_AUTO_TASK = true; 

const colors = {
    reset: "\x1b[0m",
    cyan: "\x1b[36m",
    yellow: "\x1b[33m",
    red: "\x1b[31m",
    green: "\x1b[32m",
    gray: "\x1b[90m"
};

let ACCOUNTS = [];

try {
    const raw = fs.readFileSync('./data.txt', 'utf8');
    const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);

    if (lines.length === 0) throw new Error("data.txt file is empty!");

    for (const [i, rawData] of lines.entries()) {
        try {
            let initData = rawData;
            if (rawData.includes('tgWebAppData=')) {
                const params = new URLSearchParams(rawData);
                initData = decodeURIComponent(params.get('tgWebAppData'));
            }

            const username = `Account ${i + 1}`;
            
            ACCOUNTS.push({ initData, username: username });
        } catch {
            console.warn(`${colors.yellow}⚠️  Line ${i + 1} failed to parse, skipped.${colors.reset}`);
        }
    }
    if (ACCOUNTS.length === 0) throw new Error("No valid accounts in data.txt!");
} catch (err) {
    console.error(`${colors.red}❌ Failed to load data.txt: ${err.message}${colors.reset}`);
    process.exit(1);
}

function sleep(ms) { 
    return new Promise(resolve => setTimeout(resolve, ms)); 
}

function formatDelay(ms) {
    const hours = Math.floor(ms / 3600000);
    const minutes = Math.floor((ms % 3600000) / 60000);
    const seconds = Math.floor((ms % 60000) / 1000);
    return `${hours}h ${minutes}m ${seconds}s`;
}

function getMsUntilNextReset() {
    const now = new Date();
    const nextReset = new Date();
    
    nextReset.setUTCHours(0, 3, 0, 0); 
    
    if (now.getTime() >= nextReset.getTime()) {
        nextReset.setUTCDate(nextReset.getUTCDate() + 1);
    }
    
    return nextReset.getTime() - now.getTime();
}

async function request(endpoint, method = "GET", account, payload = null) {
    const { initData } = account;
    try {
        const url = `${BASE_URL}${endpoint}`;
        const headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Accept": "application/json, text/plain, */*",
            "Origin": "https://citrobot.info",
            "Referer": "https://citrobot.info/",
            "x-telegram-init-data": initData
        };

        const options = { method, headers };

        if (method === "POST") {
            headers["Content-Type"] = "application/json";
            options.body = payload ? JSON.stringify(payload) : "{}";
        }

        const res = await fetch(url, options);
        
        if (res.status === 200 || res.status === 204) {
            const text = await res.text();
            if (!text) return { success: true, http_status: res.status };
            try { 
                const parsed = JSON.parse(text); 
                parsed.http_status = res.status; 
                return parsed; 
            } catch { 
                return { success: true, message: text, http_status: res.status }; 
            }
        }

        const text = await res.text();
        if (text.trim().startsWith('<')) return { http_status: res.status, error: "404 Not Found" };

        try { 
            const parsed = JSON.parse(text); 
            parsed.http_status = res.status;
            return parsed;
        } catch { 
            return { http_status: res.status, raw_text: text }; 
        }
    } catch (err) {
        return { error: err.message, http_status: 500 }; 
    }
}

async function processAccount(account) {
    let result = {
        dailyStatus: '☑️',
        taskStatus: '☑️ Skip ',
        earnedExp: 0,
        finalExp: 0,
        streak: 0,
        reason: null
    };

    await request("/auth/", "POST", account);

    let statsData = await request("/auth/leveling/main_info_stats/?period=last_week", "GET", account);
    if (!statsData || statsData.exp_balance === undefined) {
        result.dailyStatus = '❌';
        result.taskStatus = '❌ Error';
        result.reason = "Token Expired or Network Issue. Please update initData.";
        return result;
    }
    const startingExp = parseFloat(statsData.exp_balance) || 0;

    let taskFailed = false;
    if (ENABLE_AUTO_TASK) {
        const t1 = await request("/auth/leveling/subscribe_twitter/", "GET", account);
        if (t1 && t1.http_status >= 400 && t1.http_status !== 404) { result.reason = "Failed to verify Twitter task."; taskFailed = true; }
        await sleep(1500); 

        const t2 = await request("/auth/check_chat_member/?channel=wallet_community", "GET", account);
        if (t2 && t2.http_status >= 400) { result.reason = "Failed to verify 'wallet_community'. Please join manually."; taskFailed = true; }
        await sleep(1500); 

        const t3 = await request("/auth/check_chat_member/?channel=citronus_cex", "GET", account);
        if (t3 && t3.http_status >= 400) { result.reason = "Failed to verify 'citronus_cex'. Please join manually."; taskFailed = true; }
        await sleep(1500); 
    }

    const dailyRes = await request("/auth/leveling/daily_login/", "GET", account);
    if (dailyRes && (dailyRes.http_status === 200 || dailyRes.http_status === 204)) {
        result.dailyStatus = '✅';
    } else if (dailyRes && dailyRes.http_status >= 400 && dailyRes.http_status !== 400) {
        result.dailyStatus = '⚠️';
        if (!result.reason) result.reason = "Daily claim failed (Server error).";
    }

    statsData = await request("/auth/leveling/main_info_stats/?period=last_week", "GET", account);
    
    result.finalExp = parseFloat(statsData.exp_balance) || startingExp;
    result.streak = statsData.daily_login_streak || 0;
    result.earnedExp = result.finalExp - startingExp;

    if (taskFailed) {
        result.taskStatus = '⚠️ Fail ';
    } else if (result.earnedExp > 0) {
        result.taskStatus = '✅ Done ';
    }

    return result;
}

async function startBot() {
    while (true) {
        console.clear();
        console.log(`\n---------------------------------------------------------------------------`);
        console.log(` Citrobot Auto-Daily & Task | Loaded ${ACCOUNTS.length} Accounts`);
        console.log(` Join Telegram: ${colors.cyan}@LapakShare${colors.reset}`);
        console.log(`---------------------------------------------------------------------------`);

        let totalBalance = 0;
        let totalClaimed = 0;

        for (const account of ACCOUNTS) {
            const res = await processAccount(account);
            
            const now = new Date();
            const timeStr = now.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

            const logLine = `[${timeStr}] [${account.username}] Daily: ${res.dailyStatus} | Tasks: ${res.taskStatus} | Bal: ${res.finalExp} (+${res.earnedExp}) | Streak: ${res.streak}`;
            console.log(logLine);

            if (res.reason) {
                const errorIcon = res.taskStatus.includes('Error') ? '❌' : '⚠️';
                console.log(`${colors.gray}           ↳ ${errorIcon} Reason: ${res.reason}${colors.reset}`);
            }

            totalBalance += res.finalExp;
            if (res.dailyStatus === '✅' || res.dailyStatus === '☑️') totalClaimed++;

            await sleep(3000); 
        }

        const delayMs = getMsUntilNextReset();
        
        console.log(`---------------------------------------------------------------------------`);
        console.log(`📊 DASHBOARD: Total EXP: ${colors.green}${totalBalance}${colors.reset} | Success: ${totalClaimed}/${ACCOUNTS.length} | Next Run: ${colors.cyan}${formatDelay(delayMs)}${colors.reset}`);
        console.log(`🚀 Script provided by ${colors.yellow}@LapakShare${colors.reset}`);
        console.log(`---------------------------------------------------------------------------`);
        
        console.log(`${colors.gray}💤 Standby mode. Bot will automatically restart at 00:03 UTC...${colors.reset}`);
        await sleep(delayMs);
    }
}

startBot();