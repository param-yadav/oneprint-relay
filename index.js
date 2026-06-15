// OnePrint Teleport Relay Server
// Run with: node teleport_server.js
// Dependencies: npm install ws

const { WebSocketServer } = require('ws');
const http = require('http');

const PORT = process.env.PORT || 8080;
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OnePrint Teleport Relay Server is Running\n');
});

const wss = new WebSocketServer({ server });
const rooms = new Map(); // Pairing code -> { host, client, publicKey, hostTimeout, clientTimeout }

console.log(`Starting Teleport Server on port ${PORT}...`);

wss.on('connection', (ws) => {
    let currentCode = null;
    let isHost = false;

    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message.toString());
            
            switch (data.type) {
                case 'register_host': {
                    // Android phone starts or reconnects session
                    currentCode = data.code;
                    isHost = true;
                    
                    if (rooms.has(currentCode)) {
                        const room = rooms.get(currentCode);
                        
                        // Cancel host teardown timeout if active
                        if (room.hostTimeout) {
                            clearTimeout(room.hostTimeout);
                            room.hostTimeout = null;
                        }
                        
                        // Close old host socket if different
                        if (room.host && room.host !== ws) {
                            try { room.host.close(); } catch(e) {}
                        }
                        
                        room.host = ws;
                        console.log(`[Room ${currentCode}] Host reconnected.`);
                        ws.send(JSON.stringify({ type: 'registered' }));
                        
                        if (room.client) {
                            // Notify client and host of mutual connectivity restoration
                            room.client.send(JSON.stringify({ type: 'host_reconnected' }));
                            ws.send(JSON.stringify({ type: 'client_connected' }));
                        }
                    } else {
                        rooms.set(currentCode, {
                            host: ws,
                            client: null,
                            publicKey: data.publicKey,
                            hostTimeout: null,
                            clientTimeout: null
                        });
                        console.log(`[Room ${currentCode}] Host registered. RSA Public Key size: ${data.publicKey.length}`);
                        ws.send(JSON.stringify({ type: 'registered' }));
                    }
                    break;
                }
                
                case 'join_client': {
                    // Web browser enters code to connect/reconnect
                    currentCode = data.code;
                    isHost = false;
                    
                    const room = rooms.get(currentCode);
                    if (!room) {
                        ws.send(JSON.stringify({ type: 'error', message: 'Room not found. Invalid code.' }));
                        ws.close();
                        return;
                    }
                    
                    // Cancel client teardown timeout if active
                    if (room.clientTimeout) {
                        clearTimeout(room.clientTimeout);
                        room.clientTimeout = null;
                    }
                    
                    // Close old client socket if different
                    if (room.client && room.client !== ws) {
                        try { room.client.close(); } catch(e) {}
                    }
                    
                    room.client = ws;
                    console.log(`[Room ${currentCode}] Client joined successfully.`);
                    
                    // Send publicKey to client
                    ws.send(JSON.stringify({
                        type: 'paired',
                        publicKey: room.publicKey
                    }));
                    
                    // Notify host
                    if (room.host) {
                        room.host.send(JSON.stringify({
                            type: 'client_connected'
                        }));
                    }
                    break;
                }
                
                case 'print_job': {
                    // Client sends print job to host
                    if (isHost) return;
                    const room = rooms.get(currentCode);
                    if (room && room.host) {
                        console.log(`[Room ${currentCode}] Client sent print job. Forwarding payload to host...`);
                        room.host.send(JSON.stringify({
                            type: 'receive_job',
                            encryptedFile: data.encryptedFile, // Base64 string of encrypted document
                            encryptedKey: data.encryptedKey,   // Base64 string of RSA encrypted AES key
                            iv: data.iv,                       // Base64 GCM IV
                            fileName: data.fileName,
                            printSettings: data.printSettings
                        }));
                    } else {
                        ws.send(JSON.stringify({ type: 'error', message: 'Host disconnected. Payload could not be delivered.' }));
                    }
                    break;
                }
                
                case 'status_update': {
                    // Host reports status back to client
                    if (!isHost) return;
                    const room = rooms.get(currentCode);
                    if (room && room.client) {
                        console.log(`[Room ${currentCode}] Host status update: ${data.status} (${data.progress}%)`);
                        room.client.send(JSON.stringify({
                            type: 'status_changed',
                            status: data.status,
                            progress: data.progress,
                            message: data.message
                        }));
                    }
                    break;
                }
            }
        } catch (e) {
            console.error('Error processing message:', e);
            ws.send(JSON.stringify({ type: 'error', message: 'Malformed JSON payload' }));
        }
    });

    ws.on('close', () => {
        if (currentCode && rooms.has(currentCode)) {
            const room = rooms.get(currentCode);
            if (isHost) {
                if (room.host === ws) {
                    room.host = null;
                    console.log(`[Room ${currentCode}] Host socket closed. Starting 15s grace period...`);
                    
                    room.client?.send(JSON.stringify({ 
                        type: 'host_disconnected', 
                        message: 'Connection to phone lost. Attempting to recover...' 
                    }));
                    
                    room.hostTimeout = setTimeout(() => {
                        if (room.host === null) {
                            console.log(`[Room ${currentCode}] Host grace period expired. Deleting room.`);
                            room.client?.send(JSON.stringify({ type: 'error', message: 'Mobile app closed the session.' }));
                            room.client?.close();
                            rooms.delete(currentCode);
                        }
                    }, 15000);
                }
            } else {
                if (room.client === ws) {
                    room.client = null;
                    console.log(`[Room ${currentCode}] Client socket closed. Starting 15s grace period...`);
                    
                    room.host?.send(JSON.stringify({ 
                        type: 'client_disconnected', 
                        message: 'Web user connection lost. Attempting to recover...' 
                    }));
                    
                    room.clientTimeout = setTimeout(() => {
                        if (room.client === null) {
                            console.log(`[Room ${currentCode}] Client grace period expired.`);
                            if (room.host) {
                                room.host.send(JSON.stringify({
                                    type: 'client_disconnected',
                                    message: 'Web connection lost permanently.'
                                }));
                            } else {
                                rooms.delete(currentCode);
                            }
                        }
                    }, 15000);
                }
            }
        }
    });
});

server.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
});
