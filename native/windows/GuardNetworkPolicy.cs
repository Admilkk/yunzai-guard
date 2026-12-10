using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

// A dynamic WFP session owns every object. Closing its handle removes the
// sublayer and filters, including when Windows terminates the broker.
internal sealed class GuardNetworkPolicy : IDisposable
{
    private static readonly Guid ConnectV4 = new Guid("c38d57d1-05a7-4c33-904f-7fbceee60e82");
    private static readonly Guid ConnectV6 = new Guid("4a72393b-319f-44bc-84c3-ba54dcb3b6b4");
    private static readonly Guid PackageId = new Guid("71bc78fa-f17c-4997-a602-6abb261f351c");
    private static readonly Guid AddressKey = new Guid("b235ae9a-1d64-49b8-a44c-5ff3d9095045");
    private static readonly Guid PortKey = new Guid("c35a604d-d22b-4e1a-91b4-68f674ee674b");
    private static readonly Guid ProtocolKey = new Guid("3971ef2b-623e-4f9a-8cb1-6e79b806b9a7");
    private const uint FilterClearActionRight = 8;
    private const uint ActionBlock = 0x1001, ActionPermit = 0x1002;
    private const int Uint8 = 1, Uint16 = 2, Uint64 = 4, Sid = 13, MaskV4 = 256, MaskV6 = 257;
    private const int MaxPolicy = 32768;
    private readonly EngineHandle engine;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Display
    {
        public string name, description;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Session
    {
        public Guid key;
        public Display display;
        public uint flags, timeout, pid;
        public IntPtr sid;
        public string username;
        public int kernelMode;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Blob
    {
        public uint size;
        public IntPtr data;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Sublayer
    {
        public Guid key;
        public Display display;
        public uint flags;
        public IntPtr provider;
        public Blob providerData;
        public ushort weight;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Value
    {
        public int type;
        // For the integral union members used here, Windows x64 is little-endian.
        public IntPtr data;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Condition
    {
        public Guid key;
        public int match;
        public Value value;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Action
    {
        public uint type;
        public Guid key;
    }

    [StructLayout(LayoutKind.Explicit, Size = 16)]
    private struct Context
    {
        [FieldOffset(0)] public ulong raw;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Filter
    {
        public Guid key;
        public Display display;
        public uint flags;
        public IntPtr provider;
        public Blob providerData;
        public Guid layer, sublayer;
        public Value weight;
        public uint conditionCount;
        public IntPtr conditions;
        public Action action;
        public Context context;
        public IntPtr reserved;
        public ulong id;
        public Value effectiveWeight;
    }

    private sealed class EngineHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        public EngineHandle() : base(true) { }
        protected override bool ReleaseHandle() { return FwpmEngineClose0(handle) == 0; }
    }

    [DllImport("fwpuclnt.dll", ExactSpelling = true)]
    private static extern uint FwpmEngineOpen0(IntPtr server, uint auth, IntPtr identity, ref Session session, out EngineHandle handle);
    [DllImport("fwpuclnt.dll", ExactSpelling = true)]
    private static extern uint FwpmEngineClose0(IntPtr handle);
    [DllImport("fwpuclnt.dll", ExactSpelling = true)]
    private static extern uint FwpmTransactionBegin0(EngineHandle handle, uint flags);
    [DllImport("fwpuclnt.dll", ExactSpelling = true)]
    private static extern uint FwpmTransactionCommit0(EngineHandle handle);
    [DllImport("fwpuclnt.dll", ExactSpelling = true)]
    private static extern uint FwpmSubLayerAdd0(EngineHandle handle, ref Sublayer sublayer, IntPtr descriptor);
    [DllImport("fwpuclnt.dll", ExactSpelling = true)]
    private static extern uint FwpmFilterAdd0(EngineHandle handle, ref Filter filter, IntPtr descriptor, IntPtr id);

    private sealed class Rule
    {
        public string id, action;
        public IPAddress address;
        public int prefix;
        public int port, protocol;
    }

    private GuardNetworkPolicy(EngineHandle handle) { engine = handle; }

    public void Dispose() { engine.Dispose(); }

    public static GuardNetworkPolicy Open(string sid, string policyFilePath)
    {
        var package = new SecurityIdentifier(sid);
        // A Guard profile SID has eight subauthorities, beginning with AppPackage (2).
        // Refuse well-known group SIDs such as ALL APPLICATION PACKAGES.
        if (!Regex.IsMatch(package.Value, @"\AS-1-15-2(?:-[0-9]+){7}\z"))
            throw new ArgumentException("Expected a private AppContainer package SID", "sid");
        var rules = ReadRules(policyFilePath);
        var bytes = new byte[package.BinaryLength];
        package.GetBinaryForm(bytes, 0);
        IntPtr packagePointer = Marshal.AllocHGlobal(bytes.Length);
        EngineHandle handle = null;
        try
        {
            Marshal.Copy(bytes, 0, packagePointer, bytes.Length);
            var session = new Session
            {
                key = Guid.NewGuid(),
                display = new Display { name = "Yunzai Guard egress" },
                flags = 1, // FWPM_SESSION_FLAG_DYNAMIC
                timeout = 5000,
            };
            Check(FwpmEngineOpen0(IntPtr.Zero, 10, IntPtr.Zero, ref session, out handle), "open session");
            Check(FwpmTransactionBegin0(handle, 0), "begin transaction");
            var sublayer = new Sublayer
            {
                key = Guid.NewGuid(),
                display = session.display,
                weight = ushort.MaxValue,
            };
            Check(FwpmSubLayerAdd0(handle, ref sublayer, IntPtr.Zero), "add sublayer");
            for (int i = 0; i < rules.Count; i++)
            {
                var rule = rules[i];
                long weight = long.MaxValue - i;
                if (rule.address == null || rule.address.AddressFamily == AddressFamily.InterNetwork)
                    AddRule(handle, sublayer.key, ConnectV4, packagePointer, rule, weight);
                if (rule.address == null || rule.address.AddressFamily == AddressFamily.InterNetworkV6)
                    AddRule(handle, sublayer.key, ConnectV6, packagePointer, rule, weight);
            }
            Check(FwpmTransactionCommit0(handle), "commit transaction");
            var owner = new GuardNetworkPolicy(handle);
            handle = null;
            return owner;
        }
        finally
        {
            if (handle != null) handle.Dispose();
            Marshal.FreeHGlobal(packagePointer);
        }
    }

    private static List<Rule> ReadRules(string file)
    {
        string text;
        using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (stream.Length > MaxPolicy) throw new IOException("WFP egress policy is too large");
            using (var reader = new StreamReader(stream, new UTF8Encoding(false, true), false))
                text = reader.ReadToEnd();
        }
        var json = new JavaScriptSerializer { MaxJsonLength = MaxPolicy, RecursionLimit = 8 };
        var policy = ReadObject(json.DeserializeObject(text), "defaultAction", "rules");
        object rows;
        if (!policy.TryGetValue("rules", out rows) || !(rows is object[]) || ((object[])rows).Length > 128)
            throw new IOException("Invalid WFP egress rules");
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var rules = new List<Rule>();
        foreach (object item in (object[])rows)
        {
            var input = ReadObject(item, "id", "action", "address", "port", "protocol");
            string id = ReadString(input, "id");
            if (!Regex.IsMatch(id, @"\A[A-Za-z0-9_.-]{1,64}\z") || !ids.Add(id))
                throw new IOException("Invalid or duplicate WFP egress rule ID");
            var rule = new Rule { id = id, action = ReadAction(input, "action") };
            object value;
            if (input.TryGetValue("address", out value)) ReadAddress(rule, value);
            if (input.TryGetValue("port", out value))
            {
                if (!(value is int) || (int)value < 1 || (int)value > 65535)
                    throw new IOException("Invalid WFP egress port");
                rule.port = (int)value;
            }
            if (input.TryGetValue("protocol", out value))
            {
                string protocol = value as string;
                if (protocol == "tcp") rule.protocol = 6;
                else if (protocol == "udp") rule.protocol = 17;
                else throw new IOException("Invalid WFP egress protocol");
            }
            rules.Add(rule);
        }
        rules.Add(new Rule { id = "default", action = ReadAction(policy, "defaultAction") });
        return rules;
    }

    private static IDictionary<string, object> ReadObject(object value, params string[] keys)
    {
        var result = value as IDictionary<string, object>;
        if (result == null) throw new IOException("Invalid WFP egress object");
        foreach (string key in result.Keys)
            if (Array.IndexOf(keys, key) < 0) throw new IOException("Unknown WFP egress policy key");
        return result;
    }

    private static string ReadString(IDictionary<string, object> input, string key)
    {
        object value;
        if (input.TryGetValue(key, out value) && value is string) return (string)value;
        throw new IOException("Missing or invalid WFP egress " + key);
    }

    private static string ReadAction(IDictionary<string, object> input, string key)
    {
        string action = ReadString(input, key);
        if (action == "allow" || action == "audit" || action == "deny") return action;
        throw new IOException("Invalid WFP egress action");
    }

    private static void ReadAddress(Rule rule, object value)
    {
        string text = value as string;
        if (text == null || text.Length > 64 || !Regex.IsMatch(text, @"\A[0-9A-Fa-f:.]+(?:/[0-9]{1,3})?\z"))
            throw new IOException("Invalid WFP egress address");
        string[] parts = text.Split('/');
        IPAddress address;
        if (!IPAddress.TryParse(parts[0], out address) ||
            (address.AddressFamily == AddressFamily.InterNetwork && parts[0] != address.ToString()))
            throw new IOException("Invalid WFP egress address");
        int width = address.AddressFamily == AddressFamily.InterNetwork ? 32 : 128;
        int prefix = parts.Length == 1 ? width : int.Parse(parts[1], CultureInfo.InvariantCulture);
        if (prefix > width) throw new IOException("Invalid WFP egress prefix length");
        // A dual-stack socket uses the IPv4 ALE layer for IPv4 traffic.
        if (address.IsIPv4MappedToIPv6 && prefix >= 96)
        {
            address = address.MapToIPv4();
            prefix -= 96;
        }
        rule.address = address;
        rule.prefix = prefix;
    }

    private static Condition Match(Guid field, int type, IntPtr value)
    {
        return new Condition { key = field, value = new Value { type = type, data = value } };
    }

    private static void AddRule(EngineHandle handle, Guid sublayer, Guid layer, IntPtr package, Rule rule, long weight)
    {
        if (rule.port != 0 && rule.protocol == 0)
        {
            // The remote-port field can represent an ICMP code in WFP.
            AddFilter(handle, sublayer, layer, package, rule, weight, 6);
            AddFilter(handle, sublayer, layer, package, rule, weight, 17);
        }
        else AddFilter(handle, sublayer, layer, package, rule, weight, rule.protocol);
    }

    private static void AddFilter(EngineHandle handle, Guid sublayer, Guid layer, IntPtr package, Rule rule, long weight, int protocol)
    {
        IntPtr address = IntPtr.Zero, conditions = IntPtr.Zero, weightPointer = IntPtr.Zero;
        try
        {
            var matches = new List<Condition> { Match(PackageId, Sid, package) };
            if (rule.address != null && rule.prefix != 0)
            {
                byte[] bytes = rule.address.GetAddressBytes();
                if (bytes.Length == 4)
                {
                    // WFP stores IPv4 addresses and masks in host byte order.
                    uint ipv4 = ((uint)bytes[0] << 24) | ((uint)bytes[1] << 16) | ((uint)bytes[2] << 8) | bytes[3];
                    uint mask = uint.MaxValue << (32 - rule.prefix);
                    address = Marshal.AllocHGlobal(8);
                    Marshal.WriteInt32(address, unchecked((int)(ipv4 & mask)));
                    Marshal.WriteInt32(address, 4, unchecked((int)mask));
                    matches.Add(Match(AddressKey, MaskV4, address));
                }
                else
                {
                    for (int i = 0; i < 16; i++)
                    {
                        int bits = Math.Max(0, Math.Min(8, rule.prefix - i * 8));
                        bytes[i] &= (byte)(0xff << (8 - bits));
                    }
                    address = Marshal.AllocHGlobal(17);
                    Marshal.Copy(bytes, 0, address, bytes.Length);
                    Marshal.WriteByte(address, 16, (byte)rule.prefix);
                    matches.Add(Match(AddressKey, MaskV6, address));
                }
            }
            if (rule.port != 0) matches.Add(Match(PortKey, Uint16, new IntPtr(rule.port)));
            if (protocol != 0) matches.Add(Match(ProtocolKey, Uint8, new IntPtr(protocol)));

            int size = Marshal.SizeOf(typeof(Condition));
            conditions = Marshal.AllocHGlobal(size * matches.Count);
            for (int i = 0; i < matches.Count; i++)
                Marshal.StructureToPtr(matches[i], IntPtr.Add(conditions, i * size), false);
            weightPointer = Marshal.AllocHGlobal(8);
            Marshal.WriteInt64(weightPointer, weight);
            bool block = rule.action == "deny";
            var filter = new Filter
            {
                key = Guid.NewGuid(),
                display = new Display { name = "Yunzai Guard egress " + rule.id },
                layer = layer,
                sublayer = sublayer,
                weight = new Value { type = Uint64, data = weightPointer },
                conditionCount = (uint)matches.Count,
                conditions = conditions,
                // Soft permits leave other sublayers' security policy in force.
                // A deny clears the action write right so a soft permit cannot override it.
                flags = block ? FilterClearActionRight : 0,
                action = new Action { type = block ? ActionBlock : ActionPermit },
            };
            Check(FwpmFilterAdd0(handle, ref filter, IntPtr.Zero, IntPtr.Zero), "add filter");
        }
        finally
        {
            if (weightPointer != IntPtr.Zero) Marshal.FreeHGlobal(weightPointer);
            if (conditions != IntPtr.Zero) Marshal.FreeHGlobal(conditions);
            if (address != IntPtr.Zero) Marshal.FreeHGlobal(address);
        }
    }

    private static void Check(uint result, string operation)
    {
        if (result != 0)
            throw new Win32Exception(unchecked((int)result), "WFP egress " + operation + " failed (0x" + result.ToString("X8") + ")");
    }
}
