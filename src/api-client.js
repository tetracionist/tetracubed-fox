import axios from 'axios';

export class TetracubedAPIClient {
    constructor(baseURL, username, password) {
        this.baseURL = baseURL.replace(/\/+$/, ''); // a trailing slash would break every address
        this.username = username;
        this.password = password;
        this.accessToken = null;
        this.tokenExpiry = null;
    }

    async authenticate() {
        try {
            const params = new URLSearchParams();
            params.append('username', this.username);
            params.append('password', this.password);

            const response = await axios.post(
                `${this.baseURL}/token`,
                params,
                {
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded'
                    }
                }
            );

            this.accessToken = response.data.access_token;
            // Token expires in 30 minutes, refresh 5 minutes early
            this.tokenExpiry = Date.now() + (25 * 60 * 1000);

            return true;
        } catch (error) {
            // Say which setting is wrong, as this is the first thing to fail after a deploy.
            const status = error.response?.status;
            let reason = `nothing answered at API_BASE_URL (${error.code || error.message})`;
            if (status === 401) reason = 'the API refused API_USERNAME or API_PASSWORD';
            else if (status === 404) reason = "API_BASE_URL reaches a server, but not the API's login. Check it for an extra path";
            else if (status) reason = `the API replied with error ${status}`;

            throw new Error(`Can't log in to the Tetracubed API: ${reason}`);
        }
    }

    async ensureAuthenticated() {
        if (!this.accessToken || Date.now() >= this.tokenExpiry) {
            await this.authenticate();
        }
    }

    // Start, pause or stop a world. Returns as soon as the API has begun; it can
    // take 15 minutes to finish, so callers check back with getWorld.
    async changeWorld(name, action) {
        await this.ensureAuthenticated();

        try {
            const response = await axios.post(
                `${this.baseURL}/worlds/${encodeURIComponent(name)}/${action}`,
                {},
                {
                    headers: {
                        'Authorization': `Bearer ${this.accessToken}`
                    },
                    timeout: 120000 // a shared world's start first checks who has it
                }
            );

            return response.data;
        } catch (error) {
            console.error(`${action} failed:`, error.response?.data || error.message);
            throw new Error(error.response?.data?.detail || `Failed to ${action} ${name}`);
        }
    }

    // Link a server hosted elsewhere. The API creates it and returns the code for its mod.
    async linkWorld(name) {
        await this.ensureAuthenticated();

        try {
            const response = await axios.post(
                `${this.baseURL}/worlds`,
                { name },
                {
                    headers: {
                        'Authorization': `Bearer ${this.accessToken}`
                    },
                    timeout: 15000
                }
            );

            return response.data;
        } catch (error) {
            // Never log a successful reply: it holds the code
            console.error('Linking a server failed:', error.response?.data || error.message);
            const detail = error.response?.data?.detail;
            throw new Error((Array.isArray(detail) ? detail[0]?.msg : detail) || 'Failed to link the server');
        }
    }

    // The code for a server that already exists, to paste into its mod
    async getServerCode(name) {
        await this.ensureAuthenticated();

        try {
            const response = await axios.get(
                `${this.baseURL}/worlds/${encodeURIComponent(name)}/mod-code`,
                {
                    headers: {
                        'Authorization': `Bearer ${this.accessToken}`
                    },
                    timeout: 15000
                }
            );

            return response.data.code;
        } catch (error) {
            // Never log a successful reply: it holds the code
            console.error('Getting a server code failed:', error.response?.data || error.message);
            throw new Error(error.response?.data?.detail || 'Failed to get the code');
        }
    }

    async unlinkWorld(name) {
        await this.ensureAuthenticated();

        try {
            const response = await axios.delete(
                `${this.baseURL}/worlds/${encodeURIComponent(name)}`,
                {
                    headers: {
                        'Authorization': `Bearer ${this.accessToken}`
                    },
                    timeout: 15000
                }
            );

            return response.data;
        } catch (error) {
            console.error('Unlinking a server failed:', error.response?.data || error.message);
            throw new Error(error.response?.data?.detail || 'Failed to unlink the server');
        }
    }

    // Every world, with its state and who's playing
    async listWorlds() {
        await this.ensureAuthenticated();

        try {
            const response = await axios.get(
                `${this.baseURL}/worlds`,
                {
                    headers: {
                        'Authorization': `Bearer ${this.accessToken}`
                    },
                    timeout: 120000 // the first answer after a restart waits for Pulumi
                }
            );

            return response.data;
        } catch (error) {
            console.error('List worlds failed:', error.response?.data || error.message);
            throw new Error(error.response?.data?.detail || 'Failed to check the worlds');
        }
    }

    // Ask a world's server to back up now. Returns as soon as it's been asked.
    async backUp(name) {
        await this.ensureAuthenticated();

        try {
            const response = await axios.post(
                `${this.baseURL}/worlds/${encodeURIComponent(name)}/backups`,
                {},
                {
                    headers: {
                        'Authorization': `Bearer ${this.accessToken}`
                    },
                    timeout: 120000 // the first one after a restart waits for Pulumi
                }
            );

            return response.data;
        } catch (error) {
            console.error('Backup failed:', error.response?.data || error.message);
            throw new Error(error.response?.data?.detail || 'Failed to start a backup');
        }
    }

    // How often a world backs up, in hours
    async setBackupHours(name, hours) {
        await this.ensureAuthenticated();

        try {
            const response = await axios.put(
                `${this.baseURL}/worlds/${encodeURIComponent(name)}/backup-hours`,
                { hours },
                {
                    headers: {
                        'Authorization': `Bearer ${this.accessToken}`
                    },
                    timeout: 15000
                }
            );

            return response.data;
        } catch (error) {
            console.error('Setting the backup schedule failed:', error.response?.data || error.message);
            throw new Error(error.response?.data?.detail?.[0]?.msg || error.response?.data?.detail || 'Failed to change the backup schedule');
        }
    }

    // Change one of a world's settings. The API checks the value and keeps it across deploys.
    async changeSetting(name, setting, value) {
        await this.ensureAuthenticated();

        try {
            const response = await axios.put(
                `${this.baseURL}/worlds/${encodeURIComponent(name)}/settings`,
                { setting, value },
                {
                    headers: {
                        'Authorization': `Bearer ${this.accessToken}`
                    },
                    timeout: 15000
                }
            );

            return response.data;
        } catch (error) {
            console.error('Changing a setting failed:', error.response?.data || error.message);
            const detail = error.response?.data?.detail;
            throw new Error((Array.isArray(detail) ? detail[0]?.msg : detail) || 'Failed to change the setting');
        }
    }

    // Have the mod on a running server change or list its whitelist. Returns what the server said.
    async whitelist(name, action, player = '') {
        return this.request('post', `/worlds/${encodeURIComponent(name)}/whitelist`, { action, player }, 'Failed to reach the whitelist');
    }

    // Newest first
    async listBackups(name) {
        return this.request('get', `/worlds/${encodeURIComponent(name)}/backups`, undefined, 'Failed to list the backups');
    }

    // Restore a backup the next time that server starts. null cancels.
    async requestRestore(name, backup) {
        return this.request('put', `/worlds/${encodeURIComponent(name)}/restore`, { backup }, 'Failed to ask for the restore');
    }

    // One call to the API, with its own explanation if it says no
    async request(method, path, body, fallback) {
        await this.ensureAuthenticated();

        try {
            const response = await axios({
                method,
                url: `${this.baseURL}${path}`,
                data: body,
                headers: {
                    'Authorization': `Bearer ${this.accessToken}`
                },
                timeout: 120000 // backups wait for AWS keys the first time
            });

            return response.data;
        } catch (error) {
            console.error(`${fallback}:`, error.response?.data || error.message);
            const detail = error.response?.data?.detail;
            throw new Error((Array.isArray(detail) ? detail[0]?.msg : detail) || fallback);
        }
    }

    // A world's state, address and who's playing
    async getWorld(name) {
        await this.ensureAuthenticated();

        try {
            const response = await axios.get(
                `${this.baseURL}/worlds/${encodeURIComponent(name)}`,
                {
                    headers: {
                        'Authorization': `Bearer ${this.accessToken}`
                    },
                    timeout: 120000 // the first answer after a restart waits for Pulumi
                }
            );

            return response.data;
        } catch (error) {
            console.error('Get world failed:', error.response?.data || error.message);
            throw new Error(error.response?.data?.detail || 'Failed to check the server');
        }
    }

    // Log lines newer than the given id
    async getLogs(after) {
        await this.ensureAuthenticated();

        const response = await axios.get(`${this.baseURL}/logs`, {
            headers: { 'Authorization': `Bearer ${this.accessToken}` },
            params: { after },
            timeout: 15000
        });

        return response.data;
    }
}
