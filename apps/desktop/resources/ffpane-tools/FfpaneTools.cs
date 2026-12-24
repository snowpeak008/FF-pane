// ffpane 工具小程序（docs/agy工具小程序计划.md）。agy 的插件里登记的是它，不是 FF-pane.exe。
//
// 只做转发：标准输入一行一个请求，原样交给 FF-pane 的控制通道，把回答写回标准输出。
// 有哪些工具、谁能用，都由 FF-pane 决定，这里没有工具表，加工具不用改它。
//
// 不在 FF-pane 开的窗口里（没有窗口令牌、也没有管道名）：一启动就退。Antigravity 桌面版和 agy 共用插件目录，
// 也会拉起它。不能先回「没有工具」再退：agy 会据此删掉共用的工具说明，正开着的 agy 窗口就用不了工具了。
//
// 改了这个文件要重新编译：node apps/desktop/scripts/build-ffpane-tools.mjs（单测会核对）。

using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Threading;

internal static class FfpaneTools
{
    private const int ConnectTimeoutMs = 3000;
    // agy 已经关了这边的输入，还在等的那次调用（等消息最长 9 分钟）不用再等
    private const int DrainTimeoutMs = 2000;
    private const string ReplyHead = "{\"v\":1,\"ok\":true,\"result\":";
    private const string PipePrefix = "\\\\.\\pipe\\";

    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
    private static readonly object OutputLock = new object();
    private static readonly object CountLock = new object();
    private static Stream output;
    private static int running;

    private static int Main()
    {
        var token = Environment.GetEnvironmentVariable("FF_PANE_WINDOW_TOKEN") ?? "";
        var pipe = Environment.GetEnvironmentVariable("FF_PANE_WB_PIPE") ?? "";
        if (token.Length == 0 && pipe.Length == 0)
        {
            return 0;
        }
        output = Console.OpenStandardOutput();
        using (var input = new StreamReader(Console.OpenStandardInput(), Utf8))
        {
            string line;
            while ((line = input.ReadLine()) != null)
            {
                if (line.Trim().Length == 0)
                {
                    continue;
                }
                // 每个请求一个线程、一条连接：等消息会挂很久，不能堵住别的调用
                var request = line;
                lock (CountLock)
                {
                    running++;
                }
                var worker = new Thread(() => Handle(pipe, token, request));
                worker.IsBackground = true;
                worker.Start();
            }
        }
        var until = Environment.TickCount + DrainTimeoutMs;
        lock (CountLock)
        {
            while (running > 0)
            {
                var left = until - Environment.TickCount;
                if (left <= 0 || !Monitor.Wait(CountLock, left))
                {
                    break;
                }
            }
        }
        return 0;
    }

    private static void Handle(string pipe, string token, string request)
    {
        try
        {
            Reply(request, Forward(pipe, token, request));
        }
        catch (Exception)
        {
            Fail(request, "连不上 FF-pane，这次没有执行。FF-pane 可能已经关了，或者这个窗口要重启。");
        }
        finally
        {
            lock (CountLock)
            {
                running--;
                Monitor.PulseAll(CountLock);
            }
        }
    }

    private static string Forward(string pipe, string token, string request)
    {
        var name = pipe.StartsWith(PipePrefix, StringComparison.OrdinalIgnoreCase)
            ? pipe.Substring(PipePrefix.Length)
            : pipe;
        using (var stream = new NamedPipeClientStream(".", name, PipeDirection.InOut))
        {
            stream.Connect(ConnectTimeoutMs);
            var bytes = Utf8.GetBytes(
                "{\"v\":1,\"type\":\"mcp\",\"token\":\"" + Escape(token) + "\",\"message\":" + request + "}\n");
            stream.Write(bytes, 0, bytes.Length);
            stream.Flush();
            using (var reader = new StreamReader(stream, Utf8))
            {
                var reply = reader.ReadLine();
                if (reply == null)
                {
                    throw new IOException("closed");
                }
                return reply;
            }
        }
    }

    private static void Reply(string request, string reply)
    {
        if (!reply.StartsWith(ReplyHead, StringComparison.Ordinal) || !reply.EndsWith("}", StringComparison.Ordinal))
        {
            Fail(request, "FF-pane 没有接受这次请求。请重启这个窗口再试；还不行就重启 FF-pane。");
            return;
        }
        var body = reply.Substring(ReplyHead.Length, reply.Length - ReplyHead.Length - 1);
        // null：这是一条通知，按协议不回
        if (body != "null")
        {
            WriteLine(body);
        }
    }

    private static void Fail(string request, string message)
    {
        var id = TopLevelId(request);
        if (id != null)
        {
            WriteLine("{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"error\":{\"code\":-32000,\"message\":\"" + message + "\"}}");
        }
    }

    private static void WriteLine(string text)
    {
        var bytes = Utf8.GetBytes(text + "\n");
        lock (OutputLock)
        {
            try
            {
                output.Write(bytes, 0, bytes.Length);
                output.Flush();
            }
            catch (IOException)
            {
                // agy 已经关了，没人要这个回答
            }
        }
    }

    // 最外层的 "id"，原样取出（数字或带引号的字符串）。没有就是通知，返回 null。
    private static string TopLevelId(string json)
    {
        var depth = 0;
        for (var i = 0; i < json.Length; i++)
        {
            var ch = json[i];
            if (ch == '{' || ch == '[')
            {
                depth++;
            }
            else if (ch == '}' || ch == ']')
            {
                depth--;
            }
            else if (ch == '"')
            {
                var end = StringEnd(json, i);
                if (end < 0)
                {
                    return null;
                }
                var next = SkipSpaces(json, end + 1);
                if (depth == 1 && end - i == 3 && json.Substring(i, 4) == "\"id\"" && next < json.Length && json[next] == ':')
                {
                    var start = SkipSpaces(json, next + 1);
                    if (start < json.Length && json[start] == '"')
                    {
                        var stop = StringEnd(json, start);
                        return stop < 0 ? null : json.Substring(start, stop - start + 1);
                    }
                    var tail = start;
                    while (tail < json.Length && (char.IsDigit(json[tail]) || "+-.eE".IndexOf(json[tail]) >= 0))
                    {
                        tail++;
                    }
                    return tail == start ? null : json.Substring(start, tail - start);
                }
                i = end;
            }
        }
        return null;
    }

    private static int StringEnd(string json, int open)
    {
        for (var i = open + 1; i < json.Length; i++)
        {
            if (json[i] == '\\')
            {
                i++;
            }
            else if (json[i] == '"')
            {
                return i;
            }
        }
        return -1;
    }

    private static int SkipSpaces(string json, int index)
    {
        while (index < json.Length && char.IsWhiteSpace(json[index]))
        {
            index++;
        }
        return index;
    }

    private static string Escape(string value)
    {
        return value.Replace("\\", "\\\\").Replace("\"", "\\\"");
    }
}
