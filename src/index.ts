import Elysia from "elysia";
import staticPlugin from "@elysiajs/static";

const socket = new WebSocket("ws://192.168.4.1/ws");
const app = new Elysia();

interface BobInst {
    instructions: "steer" | "fwd" | "bwd" | "navigate" | "stop";
    speed: number;
    steer: number;
}

interface BobGeolocation {
    heading: number;
    latitude: number;
    longitude: number;
    speed: number;
    altitude: number;
    hdop: number;
    satellites: number;
}

socket.addEventListener("open", (event) => {
    console.log("Connected to the WebSocket server!");
});

socket.addEventListener("message", (event) => {
    try {
        const data = JSON.parse(event.data) as BobGeolocation;
        console.log("Message from server: ", data);
    } catch (e) {
        throw new Error("Cannot parse JSON received from BOB. Hacker is trying to control your BOB!")
    }
});

app.use(staticPlugin({
    prefix: "/",
    assets: "./public"
}));

app.all("/api/*", async ({ request }) => {
    const url = new URL(request.url);
    const target = new URL(url.pathname, "http://localhost:80");
    target.search = url.search;

    const init: RequestInit = {
        method: request.method,
        headers: request.headers
    };

    if (request.method !== "GET" && request.method !== "HEAD") {
        init.body = await request.arrayBuffer();
    }

    return fetch(target.toString(), init);
});

app.listen(8008);