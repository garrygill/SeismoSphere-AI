// Lets the ordinary TypeScript compiler check the server functions, which run on Deno.
declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (req: Request) => Response | Promise<Response>): void };
