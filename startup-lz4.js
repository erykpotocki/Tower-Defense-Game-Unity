(function () {
    "use strict";
    function decode(source, size) {
        const output = new Uint8Array(size);
        let cursor = 0, written = 0;
        function length(short) {
            if (short !== 15) return short;
            let value;
            do {
                if (cursor >= source.length) throw new Error("Truncated Unity LZ4 block");
                value = source[cursor++];
                short += value;
            } while (value === 255);
            return short;
        }
        while (cursor < source.length) {
            const token = source[cursor++];
            const literal = length(token >>> 4);
            if (cursor + literal > source.length || written + literal > size) throw new Error("Invalid LZ4 literals");
            output.set(source.subarray(cursor,cursor+literal),written);
            cursor += literal; written += literal;
            if (cursor === source.length) break;
            if (cursor + 2 > source.length) throw new Error("Truncated LZ4 match");
            const distance = source[cursor++] | (source[cursor++] << 8);
            const match = 4 + length(token & 15);
            if (!distance || distance > written || written + match > size) throw new Error("Invalid LZ4 match");
            for (let i=0;i<match;i++,written++) output[written] = output[written-distance];
        }
        if (written !== size) throw new Error("Unexpected Unity LZ4 block size");
        return output;
    }
    function encode(input) {
        const size = input.length;
        const output = new Uint8Array(size + Math.ceil(size/255) + 32);
        const table = new Int32Array(32768);
        table.fill(-1);
        let write = 0, start = 0, pos = 0;
        const word = i => input[i] | input[i+1]<<8 | input[i+2]<<16 | input[i+3]<<24;
        function extra(length) {
            for (;length >= 255; length -= 255) output[write++] = 255;
            output[write++] = length;
        }
        while (pos <= size - 12) {
            const value = word(pos);
            const hash = Math.imul(value,0x9e3779b1) >>> 17;
            const candidate = table[hash];
            table[hash] = pos;
            if (candidate < 0 || pos-candidate > 65535 || word(candidate) !== value) {
                pos++; continue;
            }

            const literals = pos-start, distance=pos-candidate;
            let count = 4;
            while (pos+count < size - 5 && input[pos+count] === input[candidate+count]) count++;
            const match = count-4;
            output[write++] = Math.min(15,literals)<<4 | Math.min(15,match);
            if (literals >= 15) extra(literals-15);
            output.set(input.subarray(start,pos),write); write += literals;
            output[write++] = distance & 255; output[write++] = distance >>> 8;
            if (match >= 15) extra(match-15);
            pos += count;
            start = pos;
        }
        const tail = size-start;
        output[write++] = Math.min(tail,15)<<4;
        if (tail >= 15) extra(tail-15);
        output.set(input.subarray(start),write);
        return output.subarray(0,write+tail);
    }
    const codec = {decode,encode};
    if (typeof module !== "undefined" && module.exports) module.exports = codec;
    else window.agewardLz4 = codec;
})();
