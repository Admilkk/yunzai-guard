using System;
using System.IO;
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
internal static class WindowsNetworkPolicyProbe
{
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("advapi32.dll")]
    static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("fwpuclnt.dll")]
    static extern uint FwpmEngineOpen0(IntPtr server, uint auth, IntPtr identity, IntPtr session,
                                       out IntPtr handle);
    [DllImport("fwpuclnt.dll")]
    static extern uint FwpmEngineClose0(IntPtr handle);
    [DllImport("fwpuclnt.dll")]
    static extern uint FwpmSubLayerCreateEnumHandle0(IntPtr engine, IntPtr template, out IntPtr handle);
    [DllImport("fwpuclnt.dll")]
    static extern uint FwpmSubLayerEnum0(IntPtr engine, IntPtr handle, uint requested, out IntPtr entries,
                                         out uint count);
    [DllImport("fwpuclnt.dll")]
    static extern uint FwpmSubLayerDestroyEnumHandle0(IntPtr engine, IntPtr handle);
    [DllImport("fwpuclnt.dll")]
    static extern uint FwpmFilterCreateEnumHandle0(IntPtr engine, IntPtr template, out IntPtr handle);
    [DllImport("fwpuclnt.dll")]
    static extern uint FwpmFilterEnum0(IntPtr engine, IntPtr handle, uint requested, out IntPtr entries,
                                       out uint count);
    [DllImport("fwpuclnt.dll")]
    static extern uint FwpmFilterDestroyEnumHandle0(IntPtr engine, IntPtr handle);
    [DllImport("fwpuclnt.dll")]
    static extern void FwpmFreeMemory0(ref IntPtr entries);
    static void Check(uint status)
    {
        if (status != 0)
            throw new IOException("WFP status: " + status.ToString("X"));
    }
    static int Offset(string type, string field)
    {
        return Marshal.OffsetOf(typeof(GuardNetworkPolicy).GetNestedType(type, BindingFlags.NonPublic), field)
            .ToInt32();
    }
    static Guid ReadGuid(IntPtr ptr)
    {
        return (Guid)Marshal.PtrToStructure(ptr, typeof(Guid));
    }
    static HashSet<Guid> Layers(IntPtr monitor)
    {
        IntPtr h, entries;
        uint count;
        Check(FwpmSubLayerCreateEnumHandle0(monitor, IntPtr.Zero, out h));
        var keys = new HashSet<Guid>();
        try
        {
            Check(FwpmSubLayerEnum0(monitor, h, 2048, out entries, out count));
            try
            {
                for (int i = 0; i < count; i++)
                {
                    IntPtr p = Marshal.ReadIntPtr(entries, i * IntPtr.Size);
                    string name = Marshal.PtrToStringUni(Marshal.ReadIntPtr(p, 16));
                    if (name == "Yunzai Guard egress")
                        keys.Add(ReadGuid(p));
                }
            }
            finally
            {
                FwpmFreeMemory0(ref entries);
            }
        }
        finally
        {
            Check(FwpmSubLayerDestroyEnumHandle0(monitor, h));
        }
        return keys;
    }
    static int MatchFilters(IntPtr monitor, Guid layer, string expectedSid)
    {
        IntPtr h, entries;
        uint count;
        int found = 0;
        var protocols = new HashSet<int>();
        int layerAt = Offset("Filter", "sublayer"), configAt = Offset("Filter", "conditions");
        int actionAt = Offset("Filter", "action"),
            weightAt = Offset("Filter", "weight") + Offset("Value", "data");
        int flagsAt = Offset("Filter", "flags"),
            valueAt = Offset("Condition", "value") + Offset("Value", "data");
        Check(FwpmFilterCreateEnumHandle0(monitor, IntPtr.Zero, out h));
        try
        {
            do
            {
                Check(FwpmFilterEnum0(monitor, h, 512, out entries, out count));
                try
                {
                    for (int i = 0; i < count; i++)
                    {
                        IntPtr p = Marshal.ReadIntPtr(entries, i * IntPtr.Size);
                        if (ReadGuid(IntPtr.Add(p, layerAt)) != layer)
                            continue;
                        found++;
                        string name = Marshal.PtrToStringUni(Marshal.ReadIntPtr(p, 16));
                        int action = Marshal.ReadInt32(p, actionAt), flags = Marshal.ReadInt32(p, flagsAt);
                        long weight = Marshal.ReadInt64(Marshal.ReadIntPtr(p, weightAt));
                        IntPtr conditions = Marshal.ReadIntPtr(p, configAt);
                        string sid = new SecurityIdentifier(Marshal.ReadIntPtr(conditions, valueAt)).Value;
                        if (sid != expectedSid)
                            throw new IOException("Unexpected filter SID");
                        int order = name.EndsWith("allow-tcp4")  ? 0
                                    : name.EndsWith("deny-udp6") ? 1
                                    : name.EndsWith("audit-udp") ? 2
                                    : name.EndsWith("deny-port") ? 3
                                                                 : 4;
                        if (order == 3)
                        {
                            int size =
                                Marshal.SizeOf(typeof(GuardNetworkPolicy)
                                                   .GetNestedType("Condition", BindingFlags.NonPublic));
                            int countAt = Offset("Filter", "conditionCount");
                            if (Marshal.ReadInt32(p, countAt) != 3)
                                throw new IOException("Expected package, port and protocol conditions");
                            IntPtr protocol = IntPtr.Add(conditions, 2 * size);
                            if (ReadGuid(protocol) != new Guid("3971ef2b-623e-4f9a-8cb1-6e79b806b9a7"))
                                throw new IOException("Missing port rule protocol");
                            protocols.Add(Marshal.ReadIntPtr(protocol, valueAt).ToInt32());
                        }
                        bool block = order == 1 || order == 3 || order == 4;
                        if (weight != long.MaxValue - order || action != (block ? 0x1001 : 0x1002) ||
                            (flags & 8) != (block ? 8 : 0))
                            throw new IOException("Unexpected ordering or action");
                    }
                }
                finally
                {
                    FwpmFreeMemory0(ref entries);
                }
            } while (count != 0);
        }
        finally
        {
            Check(FwpmFilterDestroyEnumHandle0(monitor, h));
        }
        if (found != 0 && !protocols.SetEquals(new[] { 6, 17 }))
            throw new IOException("Expected TCP and UDP for port-only rule");
        return found;
    }
    static int Main(string[] args)
    {
        IntPtr sid;
        int status =
            DeriveAppContainerSidFromAppContainerName("YunzaiGuard." + Guid.NewGuid().ToString("N"), out sid);
        if (status != 0)
            return status;
        string text;
        try
        {
            text = new SecurityIdentifier(sid).Value;
        }
        finally
        {
            FreeSid(sid);
        }
        IntPtr monitor;
        Check(FwpmEngineOpen0(IntPtr.Zero, 10, IntPtr.Zero, IntPtr.Zero, out monitor));
        try
        {
            var before = Layers(monitor);
            try
            {
                using (GuardNetworkPolicy.Open(text, args[1]))
                {
                }
                throw new InvalidOperationException("Malformed policy was installed");
            }
            catch (IOException)
            {
            }
            try
            {
                using (GuardNetworkPolicy.Open("S-1-15-2-1", args[0]))
                {
                }
                throw new InvalidOperationException("All-packages marker was accepted");
            }
            catch (ArgumentException)
            {
            }
            if (!Layers(monitor).SetEquals(before))
                throw new IOException("Failed setup left WFP objects behind");
            Guid created = Guid.Empty;
            using (GuardNetworkPolicy.Open(text, args[0]))
            {
                var added = Layers(monitor);
                added.ExceptWith(before);
                if (added.Count != 1)
                    throw new IOException("Expected one new dynamic sublayer");
                foreach (Guid key in added)
                    created = key;
                int count = MatchFilters(monitor, created, text);
                if (count != 10)
                    throw new IOException("Expected ten ordered filters, found " + count);
                Console.WriteLine("WFP native enumeration verified ten ordered, SID-scoped filters");
            }
            if (Layers(monitor).Contains(created) || MatchFilters(monitor, created, text) != 0)
                throw new IOException("Dynamic policy retained after close");
            Console.WriteLine("WFP native enumeration confirmed cleanup after session close");
        }
        finally
        {
            Check(FwpmEngineClose0(monitor));
        }
        return 0;
    }
}